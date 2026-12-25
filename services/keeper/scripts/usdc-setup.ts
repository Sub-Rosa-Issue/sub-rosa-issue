import { normalizeError } from "@sub-rosa/logging/errors";
import { createLogger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.scripts.usdc-setup");
// USDC asset provisioning (classic operations via Horizon).
//
// Establishes trustlines for the operator + both bidders to a custom-issued
// USDC asset and mints USDC to the bidders. Done in JS because stellar-cli
// `tx new change-trust` is unreliable on this version; the SAC deploy itself is
// still done with the CLI. Real assets, real trustlines — no mock.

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

const HORIZON_URL =
  process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const NETWORK = process.env.NETWORK_PASSPHRASE ?? Networks.TESTNET;
const ASSET_CODE = process.env.ASSET_CODE ?? "USDC";
const MINT_AMOUNT = process.env.MINT_AMOUNT ?? "1000"; // whole USDC per bidder
const USDC_DECIMALS = 7;

const reqEnv = (n: string): string => {
  const v = process.env[n];
  if (!v) throw new Error(`missing required env var ${n}`);
  return v;
};

/**
 * Refuse mainnet, and refuse a SAC contract id or decimals that do not belong
 * to this issuer's asset. The id is derived locally; both are optional because
 * lifecycle-e2e.sh runs this script before it deploys the SAC.
 */
function assertUsdcSetupGuard(params: {
  networkPassphrase: string;
  issuerPublicKey: string;
  sacContractId?: string;
  decimals?: number;
}): void {
  if (params.networkPassphrase === Networks.PUBLIC) {
    throw new Error("refusing to run USDC setup on mainnet");
  }
  const expected = new Asset(ASSET_CODE, params.issuerPublicKey).contractId(
    params.networkPassphrase,
  );
  if (params.sacContractId && params.sacContractId !== expected) {
    throw new Error(
      `SAC contract id mismatch: got ${params.sacContractId}, expected ${expected}`,
    );
  }
  if (params.decimals !== undefined && params.decimals !== USDC_DECIMALS) {
    throw new Error(
      `decimals mismatch: got ${params.decimals}, expected ${USDC_DECIMALS}`,
    );
  }
}

async function main() {
  const issuerKp = Keypair.fromSecret(reqEnv("ISSUER_SECRET"));
  // Checked before any transaction is built.
  assertUsdcSetupGuard({
    networkPassphrase: NETWORK,
    issuerPublicKey: issuerKp.publicKey(),
    sacContractId: process.env.USDK_SAC_CONTRACT_ID,
    decimals: process.env.USDK_DECIMALS
      ? Number(process.env.USDK_DECIMALS)
      : undefined,
  });

  const operatorKp = Keypair.fromSecret(reqEnv("OPERATOR_SECRET"));
  const bidder1Kp = Keypair.fromSecret(reqEnv("BIDDER1_SECRET"));
  const bidder2Kp = Keypair.fromSecret(reqEnv("BIDDER2_SECRET"));

  const server = new Horizon.Server(HORIZON_URL);
  const asset = new Asset(ASSET_CODE, issuerKp.publicKey());

  async function submit(sourceKp: Keypair, op: xdr.Operation) {
    const account = await server.loadAccount(sourceKp.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK,
    })
      .addOperation(op)
      .setTimeout(120)
      .build();
    tx.sign(sourceKp);
    await server.submitTransaction(tx);
  }

  // Trustlines: operator (receives the winning bid) + both bidders.
  for (const kp of [operatorKp, bidder1Kp, bidder2Kp]) {
    await submit(kp, Operation.changeTrust({ asset }));
    diagnostics.info("trustline-ok", `trustline OK: ${kp.publicKey()}`);
  }

  // Mint USDC to the bidders so they can escrow real funds.
  for (const kp of [bidder1Kp, bidder2Kp]) {
    await submit(
      issuerKp,
      Operation.payment({
        destination: kp.publicKey(),
        asset,
        amount: MINT_AMOUNT,
      }),
    );
    diagnostics.info("minted", `minted ${MINT_AMOUNT} ${ASSET_CODE} → ${kp.publicKey()}`);
  }
}

main().catch((err) => {
  diagnostics.error("usdc-setup-failed", "usdc-setup failed:", { "value1_0": normalizeError(err) });
  process.exit(1);
});
