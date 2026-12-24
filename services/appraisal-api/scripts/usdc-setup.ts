import { normalizeError } from "@sub-rosa/logging/errors";
import { createLogger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.appraisal-api.scripts.usdc-setup");
// USDC asset provisioning for the x402 e2e (classic ops via Horizon).
// Trustlines for the payer (client) + resource server, and mint USDC to the
// payer. The facilitator needs XLM only, so it gets no trustline.

import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const HORIZON_URL = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const NETWORK = process.env.NETWORK_PASSTHRASE ?? Networks.TESTNET;
const ASSET_CODE = process.env.ASSET_CODE ?? "USDC";
const MINT_AMOUNT = process.env.MINT_AMOUNT ?? "1000";

const reqEnv = (n: string): string => {
  const v = process.env[n];
  if (!v) throw new Error(`missing required env var ${n}`);
  return v;
};

export function assertUsdcSetupAsset(params: {
  networkPassphrase: string;
  issuerPublicKey: string;
  sacContractId: string | undefined;
  decimals: number | undefined;
}): void {
  if (params.networkPassphrase === Networks.PUBLIC) {
    throw new Error("refusing to run USDC setup on mainnet (public network passphrase)");
  }
  const expectedSacContractId = new Asset(ASSET_CODE, params.issuerPublicKey).contractId(params.networkPassphrase);
  if (params.sacContractId !== undefined && params.sacContractId !== expectedSacContractId) {
    throw new Error(`SAC contract id mismatch: got ${params.sacContractId}, expected ${expectedSacContractId}`);
  }
  const expectedDecimals = 7;
  if (params.decimals !== undefined && params.decimals !== expectedDecimals) {
    throw new Error(`decimals mismatch: got ${params.decimals}, expected ${expectedDecimals}`);
  }
}

async function main() {
  const issuerKp = Keypair.fromSecret(reqEnv("ISSUER_SECRET"));
  const clientKp = Keypair.fromSecret(reqEnv("CLIENT_SECRET"));
  const serverKp = Keypair.fromSecret(reqEnv("SERVER_SECRET"));

  // Refuse mainnet and SAC/decimals mismatches before any transaction is built.
  assertUsdcSetupAsset({
    networkPassphrase: NETWORK,
    issuerPublicKey: issuerKp.publicKey(),
    sacContractId: process.env.USDK_SAC_CONTRACT_ID,
    decimals: process.env.USDK_DECIMALS
      ? Number(process.env.USDK_DECIMALS)
      : undefined,
  });

  const server = new Horizon.Server(HORIZON_URL);
  const asset = new Asset(ASSET_CODE, issuerKp.publicKey());

  async function submit(sourceKp: Keypair, op: xdr.Operation) {
    const account = await server.loadAccount(sourceKp.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
      .addOperation(op)
      .setTimeout(120)
      .build();
    tx.sign(sourceKp);
    await server.submitTransaction(tx);
  }

  for (const kp of [clientKp, serverKp]) {
    await submit(kp, Operation.changeTrust({ asset }));
    diagnostics.info("trustline-ok", `trustline OK: ${kp.publicKey()}`);
  }
  await submit(
    issuerKp,
    Operation.payment({ destination: clientKp.publicKey(), asset, amount: MINT_AMOUNT }),
  );
  diagnostics.info("minted", `minted ${MINT_AMOUNT} ${ASSET_CODE} → ${clientKp.publicKey()}`);
}

main().catch((err) => {
  diagnostics.error("usdc-setup-failed", "usdc-setup failed:", { "value1_0": normalizeError(err) });
  process.exit(1);
});
