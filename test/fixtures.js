const { ethers } = require("hardhat");

const ROLE_FOUNDER = 1;
const ROLE_ENDORSER = 2;
const ROLE_CEO = 4;
const ROLE_ALL = ROLE_FOUNDER | ROLE_ENDORSER | ROLE_CEO;

const YEAR = 365 * 24 * 3600;

async function now() {
  return (await ethers.provider.getBlock("latest")).timestamp;
}

async function increaseTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

/// Salted fingerprint of an off-chain record, as the platform would make it.
function makeCommitment(record = "made-up test record") {
  const recordDigest = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(record));
  const salt = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  return ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(["bytes32", "bytes32"], [recordDigest, salt])
  );
}

/// The valuation is ten times the hard cap unless a test names one: at the hard cap the DAO then gets 10% of the startup.
function fundingDetails(overrides = {}) {
  const hardCapAmount = overrides.hardCapAmount ?? 2000 * 1e6;
  return {
    projectName: "Proj",
    softCapAmount: 1000 * 1e6,
    hardCapAmount,
    valuation: 10n * BigInt(hardCapAmount),
    country: "US",
    websiteUrl: "https://example.com",
    shortDescription: "desc",
    companyRegistrationUrl: "https://example.com/reg",
    agreementHash: ethers.utils.id("agreement"),
    dailyLimitPercent: 10, // the DAO's setting after the deployment
    ...overrides,
  };
}

const DEFAULT_SETTINGS = {
  minForVoters: 1,
  endorserVotesForCeoPass: 3,
  endorserVotesForFundingPass: 3,
  baseRateBps: 5,
  maxRateBps: 50,
  maturationPeriod: 360 * 24 * 3600,
  poddSharePct: 22,
  minCountedHoldingUsd: 1,
  minSoftCap: 1,
  minDaoShareBps: 1, // mainnet: 500. The caps of many tests are further apart than 5% to 10% allows.
  maxDaoShareBps: 1000,
  minValidPrice: 10n ** 12n,
  maxPriceAge: 24 * 3600,
  yearlyMintCapBps: 500,
  conversionFeeBps: 100,
  minSeatSupportUsd: 1,
  minCeoVoters: 1,
  ceoRemovalVotes: 3,
  minCeoVoteValueUsd: 1,
  nonVotingWallets: [],
};

/// FundingConfig tuple (field order of FundingManagerContract.FundingConfig) from a settings object.
function fundingConfig(s) {
  return [s.minForVoters, s.endorserVotesForFundingPass, s.baseRateBps, s.maxRateBps, s.maturationPeriod, s.poddSharePct, s.minCountedHoldingUsd, s.minSoftCap, s.minDaoShareBps, s.maxDaoShareBps];
}

/// DaoConfig tuple (field order of INVTRON_DAO.DaoConfig) from a settings object.
function daoConfig(s) {
  return [s.minValidPrice, s.maxPriceAge, s.yearlyMintCapBps, s.conversionFeeBps];
}

/// GovernanceConfig tuple (field order of GovernanceManager.GovernanceConfig) from a settings object.
function governanceConfig(s) {
  return [s.endorserVotesForCeoPass, s.minSeatSupportUsd, s.minCeoVoters, s.ceoRemovalVotes, s.minCeoVoteValueUsd];
}

/// `pool`: an existing `stable` and Uniswap v2 `factory` (contract objects) in place of the test ones.
async function deployDaoFixture({ minForVoters, settings = {}, endorserCount = 26, endorserHoldingInv = "11", pool } = {}) {
  const cfg = { ...DEFAULT_SETTINGS, ...settings };
  if (minForVoters !== undefined) cfg.minForVoters = minForVoters;
  const signers = await ethers.getSigners();
  const deployer = signers[0];

  // Extra wallets so the initial Endorser set can exceed the 20 default signers
  const mnemonic = "test test test test test test test test test test test junk";
  const extraEndorsers = [];
  for (let i = 20; i < endorserCount; i++) {
    const wallet = ethers.Wallet.fromMnemonic(mnemonic, `m/44'/60'/0'/0/${i}`).connect(ethers.provider);
    await deployer.sendTransaction({ to: wallet.address, value: ethers.utils.parseEther("1") });
    extraEndorsers.push(wallet);
  }
  const initialEndorsers = signers.map((s) => s.address).slice(0, endorserCount).concat(extraEndorsers.map((w) => w.address));

  // Mock price feed with 8 decimals at $1,000 / INV
  const MockV3Aggregator = await ethers.getContractFactory("MockV3Aggregator");
  const mockFeed = await MockV3Aggregator.deploy(8, cfg.feedPrice ?? 1000n * 10n ** 8n);

  const invUsd = await (await ethers.getContractFactory("InvUsdToken")).deploy();
  const whitelist = await (await ethers.getContractFactory("WhitelistManager")).deploy();
  const fundingMgr = await (await ethers.getContractFactory("FundingManagerContract")).deploy(fundingConfig(cfg));

  const GM = await ethers.getContractFactory("GovernanceManager");
  const gov = await GM.deploy(deployer.address, initialEndorsers, governanceConfig(cfg));
  await gov.deployed();

  // Stablecoin with 6 decimals and an empty Uniswap v2 factory: the pool needs the DAO's address (see createPool).
  const stable = pool?.stable ?? (await (await ethers.getContractFactory("MockStablecoin")).deploy(6));
  const factory = pool?.factory ?? (await (await ethers.getContractFactory("MockUniswapV2Factory")).deploy());
  const buyback = await (await ethers.getContractFactory("BuybackManager")).deploy(stable.address, factory.address);

  const DAO = await ethers.getContractFactory("INVTRON_DAO");
  const dao = await DAO.deploy(
    mockFeed.address,
    deployer.address,
    invUsd.address,
    whitelist.address,
    fundingMgr.address,
    gov.address,
    buyback.address,
    daoConfig(cfg),
    cfg.nonVotingWallets
  );
  await dao.deployed();
  await gov.setDao(dao.address);
  await buyback.setDao(dao.address);
  await whitelist.setDao(dao.address);
  await fundingMgr.setDao(dao.address);
  await invUsd.transferOwnership(dao.address);

  /// Record a verification as the E-CEO (deployer).
  async function verify(address, roles = ROLE_ALL, expiresAt) {
    const exp = expiresAt ?? (await now()) + YEAR;
    await whitelist.connect(deployer).recordVerification(address, roles, exp, makeCommitment(address));
  }
  await verify(deployer.address);

  // Initial Endorsers face the same checks as later ones: verified for the Endorser role and holding $10,000 of INV.
  const endorserHolding = ethers.utils.parseUnits(endorserHoldingInv, 18);
  for (const addr of initialEndorsers) {
    if (addr === deployer.address) continue;
    // Not for the E-CEO role: the E-CEO cannot narrow or shorten such a record at once (RV09 M4), which many tests do.
    await verify(addr, ROLE_FOUNDER | ROLE_ENDORSER);
    await dao.transfer(addr, endorserHolding);
  }

  return { dao, gov, fundingMgr, invUsd, whitelist, mockFeed, buyback, stable, factory, deployer, signers, extraEndorsers, verify };
}

/// The DAO as called by the BuybackManager, the only address that may record a buy-back. `inv` is sent to it first.
async function asBuybackManager({ dao, buyback }, inv = "0") {
  if (inv !== "0") await dao.transfer(buyback.address, ethers.utils.parseUnits(inv, 18));
  await ethers.provider.send("hardhat_impersonateAccount", [buyback.address]);
  await ethers.provider.send("hardhat_setBalance", [buyback.address, "0x56BC75E2D63100000"]);
  return dao.connect(await ethers.getSigner(buyback.address));
}

/// Create the stablecoin/INV pool with this liquidity: whole dollars and whole INV. Default: $4,000,000 at $1,000 per INV.
async function createPool({ dao, stable, factory }, usd = "4000000", inv = "4000") {
  await factory.createPair(stable.address, dao.address);
  const pair = await ethers.getContractAt("MockUniswapV2Pair", await factory.getPair(stable.address, dao.address));
  await stable.mint(pair.address, ethers.utils.parseUnits(usd, 6));
  await dao.transfer(pair.address, ethers.utils.parseUnits(inv, 18));
  await pair.sync();
  return pair;
}

/// Publish a price round now: the present price again, or `answer` (8 decimals).
async function freshPrice({ mockFeed }, answer) {
  await mockFeed.setLatestData(answer ?? (await mockFeed.latestRoundData()).answer, await now());
}

/// Move the chain clock so the next block is at `ts` (no-op if already past).
async function timeTo(ts) {
  const t = await now();
  if (ts > t) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
    await ethers.provider.send("evm_mine", []);
  }
}

/// Cast Endorser votes until the proposal leaves Pending. Opening needs a majority of the eligible Endorsers and at
/// least the floor, so the count depends on the board. Starts at Endorser 10 (wrapping) and passes over wallets that are
/// not eligible, and `own`, the applicant or proposer.
async function endorseUntilOpen({ gov, signers, extraEndorsers }, own, vote, statusOf) {
  const all = signers.concat(extraEndorsers);
  for (const e of all.slice(10).concat(all.slice(0, 10))) {
    if ((await statusOf()) !== 0) return;
    if (e.address === own || !(await gov.isEligibleEndorser(e.address))) continue;
    await vote(e);
  }
  if ((await statusOf()) === 0) throw new Error("not enough eligible Endorsers to open the proposal");
}

/// Endorse CEO application `id` until it is open for holder voting.
async function endorseCeo(ctx, id) {
  const { applicant } = await ctx.gov.ceoApplications(id);
  await endorseUntilOpen(ctx, applicant, (e) => ctx.gov.connect(e).voteOnCeoByEndorser(id), async () => (await ctx.gov.ceoApplications(id)).status);
}

/// Endorse funding request `id` until it is open for holder voting. Its proposer cannot endorse it.
async function endorseFunding(ctx, id) {
  const { fundingMgr } = ctx;
  await endorseUntilOpen(ctx, await fundingMgr.proposerOf(id), (e) => fundingMgr.connect(e).voteOnFundingByEndorser(id), () => fundingMgr.fundingStatus(id));
}

/// Create a funding request from `proposer` (default: deployer) and endorse it to Active. Returns its id.
async function openFundingRequest(ctx, overrides = {}, proposer = ctx.deployer) {
  const { dao, fundingMgr } = ctx;
  await dao.connect(proposer).approve(dao.address, ethers.constants.MaxUint256);
  const dailyLimitPercent = await ctx.dao.dailyLimitPercent();
  await fundingMgr.connect(proposer).createFundingRequest(fundingDetails({ dailyLimitPercent, ...overrides }));
  const id = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
  await endorseFunding(ctx, id);
  return id;
}

/// Fresh wallets holding `invEach` INV each. Holders are self-delegated by default, so no setup call.
/// Fresh wallets are needed because every hardhat signer is an initial Endorser.
async function makeVoters(ctx, n, invEach = "10", tag = "voter") {
  const { dao } = ctx;
  const wallets = [];
  for (let i = 0; i < n; i++) {
    const key = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(`${tag}-${i}`));
    const w = new ethers.Wallet(key, ethers.provider);
    await ethers.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]); // 100 ETH
    await dao.transfer(w.address, ethers.utils.parseUnits(invEach, 18));
    wallets.push(w);
  }
  return wallets;
}

/// Cast `holder`'s funding ballot from `caster` (the holder, or a delegate the holder authorised).
function castVote(fundingMgr, caster, id, holder, inFavor) {
  return fundingMgr.connect(caster).voteOnFundingByUser(id, inFavor, holder);
}

async function deadlineOf(fundingMgr, id) {
  return (await fundingMgr.fundingRequests(id)).deadline.toNumber();
}

/// Jump to the voting deadline: voting is closed and the outcome is final.
async function toAfterVoting(fundingMgr, id) {
  await timeTo(await deadlineOf(fundingMgr, id));
}

/// Send `amount` INV out of a seated Endorser's locked bar. A seated Endorser can no longer do this itself (RV09 H2a),
/// but the eligibility checks still cover a wallet below its bar (an unfunded initial Endorser), so their tests lift the
/// lock as the GovernanceManager would, send, and put it back.
async function sellBelowBar(dao, gov, wallet, to, amount) {
  const lock = await dao.governanceLock(wallet.address);
  await ethers.provider.send("hardhat_impersonateAccount", [gov.address]);
  await ethers.provider.send("hardhat_setBalance", [gov.address, "0x56BC75E2D63100000"]);
  const asGov = dao.connect(await ethers.getSigner(gov.address));
  await asGov.setGovernanceLock(wallet.address, 0);
  await dao.connect(wallet).transfer(to.address, amount);
  await asGov.setGovernanceLock(wallet.address, lock);
  await ethers.provider.send("hardhat_stopImpersonatingAccount", [gov.address]);
}

/// Events called `name` that `contract` emitted in a receipt, also when another contract was called.
function eventsOf(contract, rc, name) {
  return rc.logs
    .filter((l) => l.address === contract.address)
    .map((l) => contract.interface.parseLog(l))
    .filter((e) => e.name === name);
}

/// Pass, release and execute a new funding request of `proposer` (default: the deployer); returns its id.
async function executedFundingRequest(ctx, tag = "executed", proposer = ctx.deployer, voterInv = "20000") {
  const { fundingMgr, deployer } = ctx;
  const id = await openFundingRequest(ctx, { softCapAmount: 1000e6, hardCapAmount: 2000e6 }, proposer);
  // One ballot counts for at most a tenth of the soft cap, so ten voters are needed.
  for (const v of await makeVoters(ctx, 10, voterInv, tag)) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.connect(deployer).releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  // The voting period outlasted the price round: publish a new one.
  await (await ctx.mockFeed.setLatestData((await ctx.mockFeed.latestRoundData()).answer, await now())).wait();
  return id;
}

/// Dollars in units of the 6-decimal test stablecoin.
const usd6 = (n) => ethers.utils.parseUnits(String(n), 6);

/// Order of BuybackManager.FilingStatus and BuybackManager.Blocked.
const FILING = ["None", "Pending", "Endorsed", "Confirmed", "Paid", "Closed", "Rejected", "Expired", "Overdue"];
const BLOCKED = ["None", "NothingWaiting", "Paused", "TooSoon", "NoValidPrice", "PriceJump", "NoPool", "PoolTooThin", "PriceTooHigh"];

/// A DAO with a small board (5 Endorsers, the deployer and E-CEO one of them, so 3 votes are a majority), an Executed
/// request (`requestId`) of its own `startup` wallet, and a `payer` with stablecoin. No pool yet: see createPool.
/// `walletInv` and `voterInv` are for another price than $1,000; `mint` gives stablecoin on a fork.
async function buybackFixture({ settings = {}, endorserCount = 5, walletInv = "10", voterInv, mint, ...rest } = {}) {
  const ctx = await deployDaoFixture({ endorserCount, settings, ...rest });
  [ctx.startup, ctx.payer] = await makeVoters(ctx, 2, walletInv, "buyback");
  await ctx.verify(ctx.startup.address, ROLE_FOUNDER);
  ctx.board = ctx.signers.slice(1, endorserCount);
  ctx.requestId = await executedFundingRequest(ctx, "buyback-executed", ctx.startup, voterInv);
  for (const w of [ctx.startup, ctx.payer]) {
    await (mint ?? ctx.stable.mint)(w.address, usd6(10_000_000));
    await ctx.stable.connect(w).approve(ctx.buyback.address, ethers.constants.MaxUint256);
  }
  return ctx;
}

/// File a payment and return its number. Default: the startup files $50,000, not the last one.
async function file(ctx, { usd = 50000, last = false, from = ctx.startup, requestId = ctx.requestId } = {}) {
  const rc = await (await ctx.buyback.connect(from).filePayment(requestId, usd6(usd), last, ethers.utils.id("evidence"))).wait();
  return eventsOf(ctx.buyback, rc, "PaymentFiled")[0].args.number.toNumber();
}

const filingStatus = async (ctx, number) => FILING[(await ctx.buyback.getFiling(number)).status];

/// Vote with the board until filing `number` leaves Pending.
async function endorseFiling(ctx, number) {
  for (const e of ctx.board) {
    if ((await filingStatus(ctx, number)) !== "Pending") return;
    await ctx.buyback.connect(e).voteOnFiling(number);
  }
}

/// File, endorse and confirm a payment; returns its number.
async function confirmedFiling(ctx, options) {
  const number = await file(ctx, options);
  await endorseFiling(ctx, number);
  await ctx.buyback.connect(ctx.deployer).confirmFiling(number);
  return number;
}

/// File, approve and pay; returns the number. The payment makes the first purchase itself when one can run.
async function paidFiling(ctx, options = {}) {
  const number = await confirmedFiling(ctx, options);
  await ctx.buyback.connect(options.payer ?? ctx.payer).payFiling(number, usd6(options.usd ?? 50000));
  return number;
}

const blockedBy = async (ctx) => BLOCKED[(await ctx.buyback.purchaseStatus()).blocked];

/// Expect buyBack to revert because of `reason`, and the view to say the same.
async function expectBlocked(ctx, reason) {
  const got = await blockedBy(ctx);
  if (got !== reason) throw new Error(`purchaseStatus says ${got}, expected ${reason}`);
  await expectError(ctx.buyback.buyBack(), `PurchaseBlocked(${BLOCKED.indexOf(reason)})`);
}

/// Run `setup` once and give every test of the describe block the same fresh state. Returns the context object.
function sharedFixture(setup) {
  const ctx = {};
  let snapshot;
  before(async function () { Object.assign(ctx, await setup()); });
  beforeEach(async function () { snapshot = await ethers.provider.send("evm_snapshot", []); });
  afterEach(async function () { await ethers.provider.send("evm_revert", [snapshot]); });
  return ctx;
}

/// Expect a revert carrying a specific custom error from Errors.sol.
async function expectError(promise, errorName) {
  const err = await promise.then(
    () => null,
    (e) => e
  );
  if (err === null) throw new Error(`expected revert with ${errorName}, but the call succeeded`);
  const msg = `${err.message} ${err.errorName ?? ""} ${err.error?.message ?? ""}`;
  if (!msg.includes(errorName)) throw new Error(`expected ${errorName}, got: ${err.message}`);
}

module.exports = {
  DEFAULT_SETTINGS,
  fundingConfig,
  daoConfig,
  governanceConfig,
  expectError,
  executedFundingRequest,
  usd6,
  buybackFixture,
  file,
  endorseFiling,
  confirmedFiling,
  paidFiling,
  filingStatus,
  blockedBy,
  expectBlocked,
  sharedFixture,
  asBuybackManager,
  createPool,
  freshPrice,
  sellBelowBar,
  eventsOf,
  timeTo,
  openFundingRequest,
  endorseCeo,
  endorseFunding,
  makeVoters,
  castVote,
  toAfterVoting,
  deadlineOf,
  ROLE_FOUNDER,
  ROLE_ENDORSER,
  ROLE_CEO,
  ROLE_ALL,
  YEAR,
  now,
  increaseTime,
  makeCommitment,
  fundingDetails,
  deployDaoFixture,
};
