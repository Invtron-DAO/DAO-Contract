const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");
const { deployDaoFixture, daoConfig, governanceConfig, DEFAULT_SETTINGS, expectError } = require("./fixtures");
const checks = require("../scripts/lib/deploy-checks");

describe("M-15 deploy safety", function () {
  this.timeout(120000);
  let ctx;
  before(async () => { ctx = await deployDaoFixture({ endorserCount: 3 }); });

  async function deployDao(over = {}) {
    const { mockFeed, deployer, invUsd, whitelist, fundingMgr, buyback } = ctx;
    const a = {
      feed: mockFeed.address, ceo: deployer.address, endorsers: [deployer.address], treasury: deployer.address,
      usd: invUsd.address, wl: whitelist.address, fm: fundingMgr.address, bb: buyback.address, ...over,
    };
    const GM = await ethers.getContractFactory("GovernanceManager");
    const gov = await GM.deploy(a.ceo, a.endorsers, governanceConfig(DEFAULT_SETTINGS));
    const DAO = await ethers.getContractFactory("INVTRON_DAO");
    return DAO.deploy(a.feed, a.treasury, a.usd, a.wl, a.fm, a.gov ?? gov.address, a.bb, daoConfig(DEFAULT_SETTINGS), []);
  }
  const Z = ethers.constants.AddressZero;

  it("deploys with valid addresses", async () => { await (await deployDao()).deployed(); });

  for (const [name, key] of [["feed", "feed"], ["initial CEO", "ceo"], ["treasury", "treasury"], ["INV-USD token", "usd"], ["whitelist manager", "wl"], ["funding manager", "fm"], ["governance manager", "gov"], ["buy-back manager", "bb"]]) {
    it(`rejects a zero ${name}`, async () => {
      await expectError(deployDao({ [key]: Z }), "ZeroAddress");
    });
  }

  it("rejects a zero initial Endorser", async () => {
    await expectError(deployDao({ endorsers: [ctx.deployer.address, Z] }), "ZeroAddress");
  });

  it("rejects a duplicate initial Endorser", async () => {
    const s = ctx.signers;
    await expectError(deployDao({ endorsers: [s[1].address, s[2].address, s[1].address] }), "DuplicateEndorser");
  });

  it("the mock feed lives under contracts/test", async () => {
    const art = await artifacts.readArtifact("MockV3Aggregator");
    expect(art.sourceName).to.equal("contracts/test/MockV3Aggregator.sol");
  });

  it("detects the mock feed and accepts a non-mock feed", async () => {
    expect(await checks.isMockFeed(ethers.provider, ctx.mockFeed.address, artifacts)).to.equal(true);
    // The DAO is a contract without any mock-only function.
    expect(await checks.isMockFeed(ethers.provider, ctx.dao.address, artifacts)).to.equal(false);
    let err;
    try { await checks.isMockFeed(ethers.provider, ctx.signers[5].address, artifacts); } catch (e) { err = e; }
    expect(err.message).to.match(/No contract/);
  });

  it("accepts a feed with the getters of a real Chainlink proxy, and refuses one with a setter of the mock", async () => {
    const selector = (signature) => ethers.utils.id(signature).slice(2, 10);
    const reads = ["decimals()", "description()", "version()", "getRoundData(uint80)", "latestRoundData()", "latestRound()",
      "phaseId()", "latestAnswer()", "latestTimestamp()", "getAnswer(uint256)", "getTimestamp(uint256)", "aggregator()"];
    const feedWith = (...signatures) => ({ getCode: async () => "0x6080" + signatures.map((s) => "8063" + selector(s) + "14").join("") });
    const addr = ctx.mockFeed.address;
    expect(await checks.isMockFeed(feedWith(...reads), addr, artifacts)).to.equal(false);
    for (const setter of ["setLatestData(int256,uint256)", "pushRound(int256,uint256)", "setPhase(uint16)", "clearRound(uint80)", "setZeroRoundIds(bool)"]) {
      expect(await checks.isMockFeed(feedWith(...reads, setter), addr, artifacts), setter).to.equal(true);
    }
  });

  it("assertFeedPrice refuses a minimum price above the feed's price, an old price and more than 18 decimals", async () => {
    const PRICE = 1000n * 10n ** 18n;
    const Feed = await ethers.getContractFactory("MockV3Aggregator");
    const messageOf = (...args) => checks.assertFeedPrice(ethers.provider, ...args).then(() => "accepted", (e) => e.message);

    const feed = await Feed.deploy(8, 1000n * 10n ** 8n);
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await feed.setLatestData(1000n * 10n ** 8n, now);
    await ethers.provider.send("evm_setNextBlockTimestamp", [now + 3600]);
    await ethers.provider.send("evm_mine", []);
    expect(await checks.assertFeedPrice(ethers.provider, feed.address, PRICE, 3600)).to.deep.equal({ description: "INV / USD (mock)", price: PRICE });
    expect(await messageOf(feed.address, PRICE + 1n, 3600)).to.match(/below _minValidPrice/);
    expect(await messageOf(feed.address, PRICE, 3599)).to.match(/3600 seconds old, more than _maxPriceAge \(3599\)/);
    expect(await messageOf((await Feed.deploy(18, PRICE)).address, PRICE, 3600)).to.equal("accepted");
    expect(await messageOf((await Feed.deploy(19, 10n * PRICE)).address, PRICE, 3600)).to.match(/19 decimals/);
  });

  it("assertReceipt rejects a failed or missing receipt", () => {
    expect(() => checks.assertReceipt({ status: 0 }, "x")).to.throw(/x failed/);
    expect(() => checks.assertReceipt(null, "x")).to.throw(/x failed/);
    expect(checks.assertReceipt({ status: 1 }, "x")).to.deep.equal({ status: 1 });
  });

  it("assertSameAddress and duplicate checks", () => {
    expect(() => checks.assertSameAddress("0x1", "0x2", "owner")).to.throw(/owner mismatch/);
    expect(() => checks.assertNoDuplicates("l", ["0xAa", "0xaA"])).to.throw(/Duplicate/);
  });

  describe("mainnet settings check", () => {
    const e = Array.from({ length: 26 }, (_, i) => ethers.Wallet.createRandom().address);
    const base = () => ({
      _priceFeedAddress: ethers.Wallet.createRandom().address, _initialCeo: e[0], _treasuryOwner: e[1], _initialEndorsers: e.join(","),
      _minForVoters: "200", _minCeoVoters: "200", _endorserVotesForCeoPass: "14", _endorserVotesForFundingPass: "14",
      _baseRateBps: "5", _maxRateBps: "50", _maturationDays: "365", _poddSharePct: "22", _minCountedHoldingUsd: "500000000", _verifiers: ethers.Wallet.createRandom().address,
      _minSoftCap: "1000000000", _minDaoShareBps: "500", _maxDaoShareBps: "1000", _minValidPrice: "1000000000000", _maxPriceAge: "86400", _yearlyMintCapBps: "500",
      _conversionFeeBps: "100", _minSeatSupportUsd: "10000000000000000000000", _ceoRemovalVotes: "10",
      _minCeoVoteValueUsd: "100000000000000000000", _nonVotingWallets: e[2],
      _stablecoin: checks.MAINNET_STABLECOIN, _uniswapV2Factory: checks.MAINNET_UNISWAP_V2_FACTORY,
    });
    const check = (env) => checks.mainnetSettings(env, e[2]);
    it("accepts a complete valid set", () => {
      const r = check(base());
      expect(r.fundingConfig.length).to.equal(10);
      expect(r.daoConfig.length).to.equal(4);
      expect(r.governanceConfig.length).to.equal(5);
      expect(checks.describeSettings(r)).to.contain("minForVoters: 200");
    });
    for (const [k, v] of [["_minForVoters", "1"], ["_minForVoters", "199"], ["_minForVoters", "201"], ["_minCeoVoters", "1"], ["_minCeoVoters", "199"], ["_yearlyMintCapBps", "499"], ["_yearlyMintCapBps", "501"], ["_endorserVotesForCeoPass", "3"], ["_endorserVotesForFundingPass", "3"], ["_endorserVotesForCeoPass", "13"], ["_endorserVotesForFundingPass", "15"], ["_endorserVotesForCeoPass", "26"], ["_yearlyMintCapBps", "900"], ["_minSoftCap", "1"], ["_maxPriceAge", "999999"],
      // the DAO gets 5% to 10% of each startup (owner's decision of 2026-12-26)
      ["_minDaoShareBps", "0"], ["_minDaoShareBps", "499"], ["_minDaoShareBps", "501"], ["_minDaoShareBps", "1001"], ["_maxDaoShareBps", "500"], ["_maxDaoShareBps", "999"], ["_maxDaoShareBps", "1001"],
      // N5: values that break core assumptions
      ["_ceoRemovalVotes", "1"], ["_ceoRemovalVotes", "2"], ["_ceoRemovalVotes", "9"], ["_ceoRemovalVotes", "11"], ["_ceoRemovalVotes", "13"], ["_ceoRemovalVotes", "34"], ["_ceoRemovalVotes", "51"],
      ["_baseRateBps", "10000"], ["_maxRateBps", "10000"], ["_baseRateBps", "0"], ["_baseRateBps", "60"],
      ["_poddSharePct", "100"], ["_poddSharePct", "0"], ["_minValidPrice", "1"], ["_minValidPrice", "1000000000000000000000000000000"],
      ["_maxPriceAge", "1"], ["_maxPriceAge", "3599"], ["_minCountedHoldingUsd", "1"], ["_minCountedHoldingUsd", "499999999"],
      ["_minSeatSupportUsd", "1000000000000000000"], ["_minSeatSupportUsd", "9999999999999999999999"], ["_minSeatSupportUsd", "100000000000000000000000"], ["_minCeoVoteValueUsd", "1"], ["_minCeoVoteValueUsd", "99999999999999999999"], ["_maturationDays", "1"], ["_treasuryOwner", "SAME_AS_CEO"], ["_priceFeedAddress", "SAME_AS_TREASURY"],
      // the buy-back pool is fixed for good: USDC and Uniswap v2, nothing else
      ["_stablecoin", "0xdAC17F958D2ee523a2206206994597C13D831ec7"], ["_uniswapV2Factory", "0x1F98431c8aD98523631AE4a59f267346ea31F984"]]) {
      it(`rejects ${k}=${v}`, () => {
        const b = base();
        b[k] = v === "SAME_AS_CEO" ? b._initialCeo : v === "SAME_AS_TREASURY" ? b._treasuryOwner : v;
        expect(() => check(b)).to.throw();
      });
    }
    for (const k of checks.REQUIRED_KEYS) {
      it(`rejects a missing ${k}`, () => { const b = base(); delete b[k]; expect(() => check(b)).to.throw(/required/); });
    }
    it("needs 26 to 50 initial Endorsers", () => {
      const more = Array.from({ length: 25 }, () => ethers.Wallet.createRandom().address);
      expect(() => check({ ...base(), _initialEndorsers: e.slice(0, 25).join(",") })).to.throw(/At least 26/);
      expect(check({ ...base(), _initialEndorsers: [...e, ...more.slice(0, 24)].join(",") }).initialEndorsers.length).to.equal(50);
      expect(() => check({ ...base(), _initialEndorsers: [...e, ...more].join(",") })).to.throw(/At most 50/);
    });
    it("rejects a zero or duplicate Endorser and a zero feed", () => {
      expect(() => check({ ...base(), _initialEndorsers: [Z, ...e.slice(1)].join(",") })).to.throw(/zero/i);
      expect(() => check({ ...base(), _initialEndorsers: [e[0], ...e.slice(0, 25)].join(",") })).to.throw(/Duplicate/);
      expect(() => check({ ...base(), _priceFeedAddress: Z })).to.throw(/zero/i);
    });
  });
});
