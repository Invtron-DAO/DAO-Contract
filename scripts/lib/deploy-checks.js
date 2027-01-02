// Shared deploy-safety helpers for dv-main.js and dv-test.js (M-15).
const { ethers } = require("ethers");

/// Throws unless `rec` is a mined receipt with status 1 (a reverted transaction is never a success).
function assertReceipt(rec, label) {
  if (!rec || rec.status !== 1) {
    throw new Error(`${label} failed (receipt status ${rec ? rec.status : "missing"}); aborting deployment`);
  }
  return rec;
}

/// Throws unless two addresses are equal (case-insensitive).
function assertSameAddress(actual, expected, label) {
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
    throw new Error(`${label} mismatch (got ${actual}, expected ${expected}); aborting`);
  }
}

function validateAddress(name, value) {
  if (!value || !ethers.utils.isAddress(value) || value === ethers.constants.AddressZero) {
    throw new Error(`Invalid or zero address for ${name}`);
  }
}

/// Throws if a list of addresses has a repeated entry.
function assertNoDuplicates(name, list) {
  const seen = new Set();
  for (const a of list) {
    const k = a.toLowerCase();
    if (seen.has(k)) throw new Error(`Duplicate address in ${name}: ${a}`);
    seen.add(k);
  }
}

/// True when the code at `addr` is the test mock feed: it has the mock's exact runtime code, or it contains the
/// selector of any function that changes the mock (its setters). The mock's getters prove nothing: a real Chainlink
/// feed has latestRound and phaseId too. Throws when there is no contract at the address.
async function isMockFeed(provider, addr, artifacts) {
  const code = (await provider.getCode(addr)).toLowerCase();
  if (code === "0x") throw new Error(`No contract at price feed address ${addr}`);
  const art = await artifacts.readArtifact("MockV3Aggregator");
  if (code === art.deployedBytecode.toLowerCase()) return true;
  const iface = new ethers.utils.Interface(art.abi);
  return Object.values(iface.functions)
    .filter((f) => f.stateMutability === "nonpayable")
    .some((f) => code.includes(iface.getSighash(f).slice(2).toLowerCase()));
}

/// Reads the feed's name and latest price (18 decimals). Throws when the price is below `minValidPrice`: every fee,
/// application and conversion would revert, and that setting cannot be changed after deployment. Also throws when the
/// price is older than `maxPriceAge` seconds or has more than 18 decimals: the INVTRON_DAO constructor would revert
/// after the other contracts are already deployed.
async function assertFeedPrice(provider, addr, minValidPrice, maxPriceAge) {
  const feed = new ethers.Contract(addr, [
    "function decimals() view returns (uint8)",
    "function description() view returns (string)",
    "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  ], provider);
  const decimals = await feed.decimals();
  if (decimals > 18) throw new Error(`The feed has ${decimals} decimals, more than 18`);
  const round = await feed.latestRoundData();
  const age = (await provider.getBlock("latest")).timestamp - round[3].toNumber();
  if (age > maxPriceAge) throw new Error(`The feed's price is ${age} seconds old, more than _maxPriceAge (${maxPriceAge})`);
  const price = BigInt(round[1]) * 10n ** BigInt(18 - decimals);
  if (price < BigInt(minValidPrice)) {
    throw new Error(`The feed's price (${ethers.utils.formatEther(price)} USD) is below _minValidPrice (${ethers.utils.formatEther(minValidPrice)} USD)`);
  }
  return { description: await feed.description(), price };
}

const REQUIRED_KEYS = [
  "_endorserVotesForCeoPass", "_endorserVotesForFundingPass", "_baseRateBps", "_maxRateBps", "_maturationDays",
  "_poddSharePct", "_minForVoters", "_minCountedHoldingUsd", "_minSoftCap", "_minDaoShareBps", "_maxDaoShareBps", "_minValidPrice", "_maxPriceAge",
  "_yearlyMintCapBps", "_conversionFeeBps", "_minSeatSupportUsd", "_minCeoVoters", "_ceoRemovalVotes",
  "_minCeoVoteValueUsd", "_nonVotingWallets", "_verifiers", "_stablecoin", "_uniswapV2Factory",
];

/// The buy-back pool of mainnet, for good: USDC and the Uniswap v2 factory (owner's decision of 2026-12-26).
const MAINNET_STABLECOIN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const MAINNET_UNISWAP_V2_FACTORY = "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f";

/// Throws unless `stablecoin` is a token named `symbol` with 6 decimals and `factory` answers like a Uniswap v2 factory.
/// Neither can be changed after deployment.
async function assertBuybackPool(provider, stablecoin, factory, symbol = "USDC") {
  for (const [name, addr] of [["_stablecoin", stablecoin], ["_uniswapV2Factory", factory]]) {
    if ((await provider.getCode(addr)) === "0x") throw new Error(`No contract at ${name} address ${addr}`);
  }
  const token = new ethers.Contract(stablecoin, ["function symbol() view returns (string)", "function decimals() view returns (uint8)"], provider);
  const [sym, decimals] = [await token.symbol(), await token.decimals()];
  if (sym !== symbol || decimals !== 6) throw new Error(`_stablecoin is ${sym} with ${decimals} decimals, expected ${symbol} with 6`);
  const f = new ethers.Contract(factory, ["function getPair(address,address) view returns (address)", "function allPairsLength() view returns (uint256)"], provider);
  await f.getPair(stablecoin, factory);
  await f.allPairsLength();
}

/// INVTRON_DAO.MAX_NON_VOTING_WALLETS.
const MAX_NON_VOTING_WALLETS = 100;

/// Parse the comma-separated non-voting list (empty or unset: none). Throws on a zero, invalid or repeated
/// address, or on more entries than the DAO accepts.
function nonVotingList(value) {
  const wallets = String(value || "").split(",").map((a) => a.trim()).filter(Boolean);
  wallets.forEach((a, i) => validateAddress(`_nonVotingWallets[${i}]`, a));
  assertNoDuplicates("_nonVotingWallets", wallets);
  if (wallets.length > MAX_NON_VOTING_WALLETS) {
    throw new Error(`At most ${MAX_NON_VOTING_WALLETS} _nonVotingWallets are allowed (got ${wallets.length})`);
  }
  return wallets;
}

/// Parse and validate every mainnet setting from `env` (process.env). Throws on the first problem, so
/// nothing is broadcast with a bad value. `deployer` is the address that will deploy, and so receives the initial
/// supply. Returns the parsed values and the three constructor tuples.
function mainnetSettings(env, deployer) {
  const need = (k) => {
    if (env[k] === undefined || String(env[k]).trim() === "") throw new Error(`${k} is required in constructor.env`);
    return String(env[k]).trim();
  };
  for (const k of ["_priceFeedAddress", "_initialCeo", "_treasuryOwner", "_initialEndorsers", ...REQUIRED_KEYS]) need(k);
  const int = (k) => {
    const v = Number(need(k));
    if (!Number.isInteger(v) || v < 0) throw new Error(`${k} must be a non-negative integer`);
    return v;
  };
  const big = (k) => {
    if (!/^\d+$/.test(need(k))) throw new Error(`${k} must be a non-negative integer`);
    return BigInt(need(k));
  };
  const list = (v) => (v ? v.split(/\s*,\s*/).filter(Boolean) : []);

  const priceFeedAddress = need("_priceFeedAddress");
  const initialCeo = need("_initialCeo");
  const treasuryOwner = need("_treasuryOwner");
  const stablecoin = need("_stablecoin");
  const uniswapV2Factory = need("_uniswapV2Factory");
  const initialEndorsers = list(env._initialEndorsers);
  const verifiers = list(env._verifiers);
  const accessLoggers = list(env._accessLoggers);
  validateAddress("_priceFeedAddress", priceFeedAddress);
  validateAddress("_initialCeo", initialCeo);
  validateAddress("_treasuryOwner", treasuryOwner);
  // The buy-back money can only ever go into this pool.
  assertSameAddress(stablecoin, MAINNET_STABLECOIN, "_stablecoin (USDC on mainnet)");
  assertSameAddress(uniswapV2Factory, MAINNET_UNISWAP_V2_FACTORY, "_uniswapV2Factory (Uniswap v2 on mainnet)");
  initialEndorsers.forEach((a, i) => validateAddress(`_initialEndorsers[${i}]`, a));
  verifiers.forEach((a, i) => validateAddress(`_verifiers[${i}]`, a));
  accessLoggers.forEach((a, i) => validateAddress(`_accessLoggers[${i}]`, a));
  assertNoDuplicates("_initialEndorsers", initialEndorsers);
  // Without a verifier nobody but the E-CEO can record identities.
  if (!verifiers.length) throw new Error("At least one address is required in _verifiers on mainnet");
  assertNoDuplicates("_verifiers", verifiers);
  const nonVotingWallets = nonVotingList(env._nonVotingWallets);
  // The deployer receives the whole supply: undistributed INV must not vote.
  validateAddress("deployer", deployer);
  if (!nonVotingWallets.some((a) => a.toLowerCase() === deployer.toLowerCase())) {
    throw new Error(`_nonVotingWallets must include the deployer address ${deployer} on mainnet`);
  }

  const s = {
    minForVoters: int("_minForVoters"),
    endorserVotesForCeoPass: int("_endorserVotesForCeoPass"),
    endorserVotesForFundingPass: int("_endorserVotesForFundingPass"),
    baseRateBps: int("_baseRateBps"),
    maxRateBps: int("_maxRateBps"),
    maturationDays: int("_maturationDays"),
    poddSharePct: int("_poddSharePct"),
    minCountedHoldingUsd: big("_minCountedHoldingUsd"),
    minSoftCap: big("_minSoftCap"),
    minDaoShareBps: int("_minDaoShareBps"),
    maxDaoShareBps: int("_maxDaoShareBps"),
    minValidPrice: big("_minValidPrice"),
    maxPriceAge: int("_maxPriceAge"),
    yearlyMintCapBps: int("_yearlyMintCapBps"),
    conversionFeeBps: int("_conversionFeeBps"),
    minSeatSupportUsd: big("_minSeatSupportUsd"),
    minCeoVoters: big("_minCeoVoters"),
    ceoRemovalVotes: big("_ceoRemovalVotes"),
    minCeoVoteValueUsd: big("_minCeoVoteValueUsd"),
  };
  const fail = (m) => { throw new Error(m); };
  if (s.minForVoters !== 200) fail(`_minForVoters must be 200 on mainnet (got ${s.minForVoters})`);
  if (s.minCeoVoters !== 200n) fail("_minCeoVoters must be 200 on mainnet");
  // Opening needs more than half of the eligible Endorsers and at least this many votes: the floor is fixed at 14.
  if (s.endorserVotesForCeoPass !== 14 || s.endorserVotesForFundingPass !== 14) fail("Endorser vote floors (_endorserVotesForCeoPass, _endorserVotesForFundingPass) must both be exactly 14 on mainnet");
  if (initialEndorsers.length < 26) fail(`At least 26 initial Endorsers are required on mainnet (got ${initialEndorsers.length})`);
  if (initialEndorsers.length > 50) fail(`At most 50 initial Endorsers are allowed (got ${initialEndorsers.length})`);
  // Rates: a request may raise at most maxRate of the voters' holdings, so cap it at 10%.
  if (s.baseRateBps < 1 || s.baseRateBps > s.maxRateBps || s.maxRateBps > 1000) {
    fail("Invalid rates: 1 <= _baseRateBps <= _maxRateBps <= 1000 (10%) on mainnet");
  }
  if (s.maturationDays < 30 || s.maturationDays > 1095) fail("_maturationDays must be between 30 and 1095 on mainnet");
  if (s.poddSharePct < 1 || s.poddSharePct > 50) fail("_poddSharePct must be between 1 and 50 on mainnet");
  if (s.minSoftCap < 1000000000n) fail("_minSoftCap must be at least 1000000000 ($1,000) on mainnet");
  // The DAO gets 5% to 10% of each startup (owner's decision of 2026-12-26).
  if (s.minDaoShareBps !== 500 || s.maxDaoShareBps !== 1000) {
    fail(`_minDaoShareBps and _maxDaoShareBps must be exactly 500 (5%) and 1000 (10%) on mainnet (got ${s.minDaoShareBps} and ${s.maxDaoShareBps})`);
  }
  // An address counts as one of the voters only with a real holding, or dust wallets fill the count.
  if (s.minCountedHoldingUsd < 500000000n) fail("_minCountedHoldingUsd must be at least 500000000 ($500) on mainnet");
  if (s.minValidPrice < 10n ** 12n || s.minValidPrice > 10n ** 18n) fail("_minValidPrice must be between 1e12 ($0.000001) and 1e18 ($1) on mainnet");
  if (s.maxPriceAge < 3600 || s.maxPriceAge > 86400) fail("_maxPriceAge must be between 3600 (1h) and 86400 (24h) seconds on mainnet");
  if (s.conversionFeeBps > 1000) fail("_conversionFeeBps must be between 0 and 1000 (100 = 1%)");
  if (s.yearlyMintCapBps !== 500) fail("_yearlyMintCapBps must be 500 (5% of the initial supply per year) on mainnet");
  // Removal needs more than half of the eligible Endorsers and at least this many votes: the minimum is fixed at 10.
  if (s.ceoRemovalVotes !== 10n) fail("_ceoRemovalVotes must be exactly 10 on mainnet (the minimum count; removal also needs a majority of eligible Endorsers)");
  // Every seat must cost real support, or verified sock-puppets take over the board.
  if (s.minSeatSupportUsd !== 10n ** 22n) fail("_minSeatSupportUsd must be exactly 10000e18 ($10,000) on mainnet");
  // A voter counts toward the election quorum only with a real stake, or dust wallets fill it.
  if (s.minCeoVoteValueUsd < 10n ** 20n) fail("_minCeoVoteValueUsd must be at least 100e18 ($100) on mainnet");
  // Treasury, feed and the initial E-CEO must be three different addresses.
  assertNoDuplicates("_priceFeedAddress/_initialCeo/_treasuryOwner", [priceFeedAddress, initialCeo, treasuryOwner]);

  const fundingConfig = [s.minForVoters, s.endorserVotesForFundingPass, s.baseRateBps, s.maxRateBps, s.maturationDays * 86400, s.poddSharePct, s.minCountedHoldingUsd, s.minSoftCap, s.minDaoShareBps, s.maxDaoShareBps];
  const daoConfig = [s.minValidPrice, s.maxPriceAge, s.yearlyMintCapBps, s.conversionFeeBps];
  const governanceConfig = [s.endorserVotesForCeoPass, s.minSeatSupportUsd, s.minCeoVoters, s.ceoRemovalVotes, s.minCeoVoteValueUsd];
  return { priceFeedAddress, initialCeo, treasuryOwner, stablecoin, uniswapV2Factory, initialEndorsers, verifiers, accessLoggers, nonVotingWallets, settings: s, fundingConfig, daoConfig, governanceConfig };
}

/// Throws unless the DAO and the GovernanceManager name each other. `dao` and `gov` are contract objects.
async function assertGovernanceWiring(dao, gov) {
  assertSameAddress(await dao.governance(), gov.address, "DAO.governance");
  assertSameAddress(await gov.dao(), dao.address, "GovernanceManager.dao");
}

/// Throws unless the DAO and the BuybackManager name each other and the BuybackManager has the right pool, governance and
/// funding manager. `dao` and `buyback` are contract objects.
async function assertBuybackWiring(dao, buyback, { stablecoin, factory, governance, fundingMgr }) {
  assertSameAddress(await dao.buybackWallet(), buyback.address, "DAO.buybackWallet");
  assertSameAddress(await buyback.dao(), dao.address, "BuybackManager.dao");
  assertSameAddress(await buyback.governance(), governance, "BuybackManager.governance");
  assertSameAddress(await buyback.fundingManager(), fundingMgr, "BuybackManager.fundingManager");
  assertSameAddress(await buyback.stablecoin(), stablecoin, "BuybackManager.stablecoin");
  assertSameAddress(await buyback.factory(), factory, "BuybackManager.factory");
}

/// FundingManagerContract getters, in the field order of its FundingConfig tuple.
const FUNDING_CONFIG_GETTERS = [
  "minForVoters", "ENDORSER_VOTES_FOR_FUNDING_PASS", "BASE_RATE_BPS", "MAX_RATE_BPS", "MATURATION_PERIOD",
  "PODD_SHARE_PCT", "MIN_COUNTED_HOLDING_USD", "MIN_SOFT_CAP", "MIN_DAO_SHARE_BPS", "MAX_DAO_SHARE_BPS",
];

/// Throws unless an existing contract may be used instead of a new one. `kind` is "WhitelistManager",
/// "InvUsdToken" or "FundingManagerContract"; `contract` is attached to the address and has a provider.
/// It must have code, have been deployed by `signer` and not be wired to a DAO yet (the DAO is always new).
/// InvUsdToken records only its owner, which is the signer until the token is handed to a DAO.
/// A funding manager's immutable settings must also equal the validated `fundingConfig`.
async function assertAttachable(kind, contract, signer, fundingConfig) {
  if ((await contract.provider.getCode(contract.address)) === "0x") {
    throw new Error(`No contract at ${kind} address ${contract.address}; aborting`);
  }
  if (kind === "InvUsdToken") {
    assertSameAddress(await contract.owner(), signer, `${kind}.owner`);
    return;
  }
  assertSameAddress(await contract.deployer(), signer, `${kind}.deployer`);
  assertSameAddress(await contract.dao(), ethers.constants.AddressZero, `${kind}.dao`);
  if (kind !== "FundingManagerContract") return;
  for (let i = 0; i < FUNDING_CONFIG_GETTERS.length; i++) {
    const getter = FUNDING_CONFIG_GETTERS[i];
    const actual = String(await contract[getter]());
    if (actual !== String(fundingConfig[i])) {
      throw new Error(`${kind}.${getter} mismatch (got ${actual}, expected ${fundingConfig[i]}); aborting`);
    }
  }
}

/// Reads each verifier appointment back from the WhitelistManager; throws on the first one missing.
async function assertVerifiersAppointed(whitelist, verifiers) {
  for (const v of verifiers) {
    if (!(await whitelist.isVerifier(v))) throw new Error(`Verifier ${v} is not appointed; aborting`);
  }
}

/// The content of info/addressInfo.json, the same keys for both deploy scripts. Takes contract objects.
function addressInfo({ dao, invUsd, whitelist, fundingMgr, governance, buyback }) {
  return {
    INVTRON_DAO_CONTRACT: dao.address,
    InvUsdToken: invUsd.address,
    WhitelistManager: whitelist.address,
    FundingManager: fundingMgr.address,
    GovernanceManager: governance.address,
    BuybackManager: buyback.address,
  };
}

/// Human-readable settings list, printed before anything is broadcast.
function describeSettings(r) {
  const lines = [`  priceFeed: ${r.priceFeedAddress}`, `  initialCeo: ${r.initialCeo}`, `  treasuryOwner: ${r.treasuryOwner}`, `  stablecoin: ${r.stablecoin}`, `  uniswapV2Factory: ${r.uniswapV2Factory}`, `  initialEndorsers: ${r.initialEndorsers.length}`, `  nonVotingWallets: ${r.nonVotingWallets.join(", ")}`];
  for (const [k, v] of Object.entries(r.settings)) lines.push(`  ${k}: ${v}`);
  return lines.join("\n");
}

module.exports = { MAINNET_STABLECOIN, MAINNET_UNISWAP_V2_FACTORY, addressInfo, assertBuybackPool, assertBuybackWiring, assertAttachable, assertFeedPrice, assertVerifiersAppointed, assertGovernanceWiring, assertReceipt, assertSameAddress, validateAddress, assertNoDuplicates, isMockFeed, nonVotingList, mainnetSettings, describeSettings, REQUIRED_KEYS };
