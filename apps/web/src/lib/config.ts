import deployment from "../../../../deployments/testnet.json";

export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
export const RPC_URL = import.meta.env.VITE_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const EXPLORER_TX = "https://stellar.expert/explorer/testnet/tx/";
export const EXPLORER_CONTRACT = "https://stellar.expert/explorer/testnet/contract/";

export const DEPLOYMENT = deployment as {
  network: string;
  admin: string;
  token: string;
  pool: string;
  capital: string;
  factory: string;
  /** The vault and factory the app began with. Their shops keep their tills. */
  first?: { capital: string; factory: string };
  /** Shops that trade by themselves, so there is something to look at (scripts/demo-shops.mjs). */
  demo?: { until: string; lender: string; shops: { name: string; slug: string; owner: string; till: string }[] };
  periodSecs: number;
  tokenKind: string;
  /** Cross-chain deposits through Circle CCTP (see scripts/deploy-cctp.sh). */
  /** Reflector fiat exchange-rate oracle (SEP-40, USD base). */
  fxOracle?: string;
  startLedger: number;
  cctp?: {
    domain: number;
    forwarder: string;
    messageTransmitter: string;
    tokenMessengerMinter: string;
    /** The USDC that CCTP mints on Stellar. */
    usdc: string;
    /** Testnet-only 1:1 swap into the till token; null when it is the same token. */
    swap: string | null;
  };
  capitalConfig: {
    fee_bps: number;
    repay_bps: number;
    limit_bps: number;
    window_periods: number;
    min_active_periods: number;
    max_advance: string;
  } & Partial<Protection>;
};

/** The extra terms of a vault with lender protections (contracts/vault). */
interface Protection {
  first_advance: string;
  trust_after_secs: number;
  max_shop_bps: number;
  max_lent_bps: number;
  reserve_bps: number;
  reserve_target_bps: number;
  late_after_secs: number;
  write_off_after_secs: number;
}

/** Null when the deployment runs the first vault, which has none of them. */
export const PROTECTION =
  DEPLOYMENT.capitalConfig.max_shop_bps === undefined ? null : (DEPLOYMENT.capitalConfig as Protection);
