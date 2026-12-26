import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ed25519 from "@noble/ed25519";
import {
  canonicalJsonBytes,
  sealSimulationReceipt,
  sealTransactionIntent,
  sealWalletCapability,
  sealWalletDescriptor,
  type RecordSigner,
} from "@agenttool/wallet";
import vectors from "@agenttool/wallet/vectors.json";
import { sha256 } from "@noble/hashes/sha2.js";

process.env.CASHLOOM_DATA_DIR = mkdtempSync(join(tmpdir(), "cashloom-agent-pay-test-"));
delete process.env.CASHLOOM_AGENT_TRUSTED_SIMULATION_KEY_IDS;

const { db } = await import("../db.ts");
const vault = await import("../vault.ts");
const { authorizeAgentPayment_wired } = await import("./agent-pay.ts");

const by = Object.fromEntries(
  (vectors as any).records.map((entry: any) => [entry.kind, entry.record]),
) as Record<string, any>;
const request = {
  descriptorJson: by.descriptor,
  capabilityJson: by.capability,
  intentJson: by.intent,
  simulationJson: by.simulation,
};
const runtime = {
  now: () => "2026-07-21T10:02:00.000Z",
  trustedSimulationKeyIds: [String(by.simulation.adapter.key_id)],
};

const testSigner = async (seedByte: number) => {
  const privateKey = new Uint8Array(32).fill(seedByte);
  const publicKey = await ed25519.getPublicKeyAsync(privateKey);
  const public_key = Buffer.from(publicKey).toString("base64url");
  const identity = {
    algorithm: "Ed25519" as const,
    key_id: `sha256:${Buffer.from(sha256(publicKey)).toString("hex")}` as const,
    public_key,
  };
  const signer: RecordSigner = {
    public_key,
    async sign_digest(digest) {
      return Buffer.from(await ed25519.signAsync(digest, privateKey)).toString(
        "base64url",
      );
    },
  };
  return { identity, signer };
};

beforeAll(async () => {
  await vault.initialize("correct horse battery staple");
});

describe("Agent Wallet host boundary", () => {
  it("fails closed on adapter trust, reserves local usage atomically, attests once, and refuses replay", async () => {
    await expect(
      authorizeAgentPayment_wired(request, {
        ...runtime,
        trustedSimulationKeyIds: [],
      }),
    ).rejects.toThrow(/No trusted Agent Wallet simulation adapters/);
    await expect(
      authorizeAgentPayment_wired(request, {
        ...runtime,
        trustedSimulationKeyIds: ["sha256:" + "0".repeat(64)],
      }),
    ).rejects.toThrow(/simulation signer is not trusted/);

    // Seed CashLoom's LOCAL durable usage at 20. The signed vector asks for
    // 10 under a max_total of 25, so caller-provided "fresh" usage could not
    // bypass this reservation.
    db.query(
      `INSERT INTO agent_capability_usage
         (grant_id, wallet_id, capability_record_id, intent_count, spent_json, updated_at)
       VALUES (?, ?, ?, 2, ?, ?)`,
    ).run(
      by.capability.grant_id,
      by.descriptor.wallet_id,
      by.capability.record_id,
      JSON.stringify([
        { asset_id: by.intent.declared_spends[0].asset_id, amount_atomic: "20" },
      ]),
      runtime.now(),
    );
    await expect(authorizeAgentPayment_wired(request, runtime)).rejects.toThrow(
      /Cumulative spend limit exceeded/,
    );

    db.query(
      `UPDATE agent_capability_usage
       SET intent_count = 0, spent_json = '[]'
       WHERE grant_id = ?`,
    ).run(by.capability.grant_id);

    const result = await authorizeAgentPayment_wired(request, runtime);
    const attestation = result.attestation;
    expect(attestation.status).toBe("authorized-not-bound");
    expect(attestation.payment_id).toBeNull();
    expect(attestation.intent_record_id).toBe(by.intent.record_id);
    expect(attestation.simulation_record_id).toBe(by.simulation.record_id);
    expect(attestation.simulation_adapter_key_id).toBe(by.simulation.adapter.key_id);

    const { body_sha256, signature, ...body } = attestation;
    const digest = sha256(canonicalJsonBytes(body));
    expect(body_sha256).toBe(`sha256:${Buffer.from(digest).toString("hex")}`);
    expect(
      await ed25519.verifyAsync(
        new Uint8Array(Buffer.from(signature, "base64url")),
        digest,
        new Uint8Array(Buffer.from(attestation.host_authority, "base64url")),
      ),
    ).toBe(true);

    const usage = db
      .query(
        "SELECT intent_count, spent_json FROM agent_capability_usage WHERE grant_id = ?",
      )
      .get(by.capability.grant_id) as { intent_count: number; spent_json: string };
    expect(usage.intent_count).toBe(1);
    expect(JSON.parse(usage.spent_json)).toEqual(by.intent.declared_spends);

    await expect(authorizeAgentPayment_wired(request, runtime)).rejects.toThrow(
      /already reserved|replay refused/,
    );
    const count = db
      .query("SELECT COUNT(*) AS count FROM agent_authorizations")
      .get() as { count: number };
    expect(count.count).toBe(1);
  });

  it("durably consumes the signed intent nonce even when record ids change", async () => {
    const authority = await testSigner(11);
    const delegate = await testSigner(12);
    const adapter = await testSigner(13);
    const unsigned = (record: Record<string, any>) => {
      const { record_id: _recordId, signature: _signature, ...core } = record;
      return core;
    };

    const descriptor = await sealWalletDescriptor(
      {
        ...unsigned(by.descriptor),
        wallet_id: "77777777-7777-4777-8777-777777777777",
        authority: authority.identity,
      } as any,
      authority.signer,
    );
    const capability = await sealWalletCapability(
      {
        ...unsigned(by.capability),
        grant_id: "88888888-8888-4888-8888-888888888888",
        wallet_id: descriptor.wallet_id,
        descriptor_id: descriptor.record_id,
        issuer: authority.identity,
        delegate: delegate.identity,
      } as any,
      authority.signer,
    );

    const makeIntentPair = async (suffix: "1" | "2") => {
      const intent = await sealTransactionIntent(
        {
          ...unsigned(by.intent),
          intent_id: `55555555-5555-4555-8555-55555555555${suffix}`,
          wallet_id: descriptor.wallet_id,
          descriptor_id: descriptor.record_id,
          grant_id: capability.grant_id,
          capability_record_id: capability.record_id,
          delegate: delegate.identity,
          nonce: "same-signed-agent-nonce",
        } as any,
        delegate.signer,
      );
      const simulation = await sealSimulationReceipt(
        {
          ...unsigned(by.simulation),
          simulation_id: `66666666-6666-4666-8666-66666666666${suffix}`,
          intent_id: intent.intent_id,
          intent_record_id: intent.record_id,
          adapter: adapter.identity,
        } as any,
        adapter.signer,
      );
      return { intent, simulation };
    };

    const first = await makeIntentPair("1");
    const second = await makeIntentPair("2");
    const signedNonceRuntime = {
      ...runtime,
      trustedSimulationKeyIds: [adapter.identity.key_id],
    };

    await expect(
      authorizeAgentPayment_wired(
        {
          descriptorJson: descriptor,
          capabilityJson: capability,
          intentJson: first.intent,
          simulationJson: first.simulation,
        },
        signedNonceRuntime,
      ),
    ).resolves.toMatchObject({
      authorized: true,
      attestation: { status: "authorized-not-bound", payment_id: null },
    });

    // Different signed intent/simulation record IDs are not enough to reuse
    // the same semantic nonce inside one wallet/grant/source scope.
    await expect(
      authorizeAgentPayment_wired(
        {
          descriptorJson: descriptor,
          capabilityJson: capability,
          intentJson: second.intent,
          simulationJson: second.simulation,
        },
        signedNonceRuntime,
      ),
    ).rejects.toThrow(/already reserved|replay refused/);

    const stored = db
      .query(
        `SELECT intent_nonce
         FROM agent_authorizations
         WHERE intent_record_id = ?`,
      )
      .get(first.intent.record_id) as { intent_nonce: string };
    expect(stored.intent_nonce).toBe("same-signed-agent-nonce");
  });

  it("refuses a call that any matching rule holds for approval, whichever rule sorts first", async () => {
    // @agenttool/wallet before 0.1.4 read only the first matching rule, so the
    // open one below hid the one that asks for the owner's approval.
    const authority = await testSigner(21);
    const delegate = await testSigner(22);
    const adapter = await testSigner(23);
    const unsigned = (record: Record<string, any>) => {
      const { record_id: _recordId, signature: _signature, ...core } = record;
      return core;
    };
    const target_account = by.capability.call_rules[0].target_account;
    const descriptor = await sealWalletDescriptor(
      { ...unsigned(by.descriptor), wallet_id: "99999999-9999-4999-8999-999999999999", authority: authority.identity } as any,
      authority.signer,
    );
    const capability = await sealWalletCapability(
      {
        ...unsigned(by.capability),
        grant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        wallet_id: descriptor.wallet_id,
        descriptor_id: descriptor.record_id,
        issuer: authority.identity,
        delegate: delegate.identity,
        call_rules: [
          { target_account, actions: ["call", "transfer"], methods: ["noop"], requires_approval: false },
          { target_account, actions: ["transfer"], methods: [], requires_approval: true },
        ],
        approval_threshold: 1,
      } as any,
      authority.signer,
    );
    const intent = await sealTransactionIntent(
      {
        ...unsigned(by.intent),
        intent_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        wallet_id: descriptor.wallet_id,
        descriptor_id: descriptor.record_id,
        grant_id: capability.grant_id,
        capability_record_id: capability.record_id,
        delegate: delegate.identity,
      } as any,
      delegate.signer,
    );
    const simulation = await sealSimulationReceipt(
      {
        ...unsigned(by.simulation),
        simulation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        intent_id: intent.intent_id,
        intent_record_id: intent.record_id,
        adapter: adapter.identity,
      } as any,
      adapter.signer,
    );

    await expect(
      authorizeAgentPayment_wired(
        { descriptorJson: descriptor, capabilityJson: capability, intentJson: intent, simulationJson: simulation },
        { ...runtime, trustedSimulationKeyIds: [adapter.identity.key_id] },
      ),
    ).rejects.toThrow(/approval/i);
    const recorded = db
      .query("SELECT COUNT(*) AS count FROM agent_authorizations WHERE intent_record_id = ?")
      .get(intent.record_id) as { count: number };
    expect(recorded.count).toBe(0);
  });
});
