const { expect } = require("chai");
const { ethers, config } = require("hardhat");
const {
  DEFAULT_SETTINGS,
  fundingConfig,
  daoConfig,
  governanceConfig,
  deployDaoFixture,
  expectError,
  eventsOf,
} = require("./fixtures");
const checks = require("../scripts/lib/deploy-checks");

const DAY = 24 * 3600;
const Z = ethers.constants.AddressZero;

const failure = (promise) => promise.then(() => "", (e) => e.message);

describe("RV09 DEPLOY: constructor bounds", function () {
  let ctx;
  before(async () => { ctx = await deployDaoFixture({ endorserCount: 3 }); });

  const deployFm = async (over) =>
    (await ethers.getContractFactory("FundingManagerContract")).deploy(fundingConfig({ ...DEFAULT_SETTINGS, ...over }));
  const deployGov = async (over) =>
    (await ethers.getContractFactory("GovernanceManager"))
      .deploy(ctx.deployer.address, [], governanceConfig({ ...DEFAULT_SETTINGS, ...over }));
  const deployDao = async (over = {}, settings = {}) => {
    const a = {
      feed: ctx.mockFeed.address, treasury: ctx.deployer.address, usd: ctx.invUsd.address,
      wl: ctx.whitelist.address, fm: ctx.fundingMgr.address, gov: ctx.gov.address, bb: ctx.buyback.address, ...over,
    };
    return (await ethers.getContractFactory("INVTRON_DAO"))
      .deploy(a.feed, a.treasury, a.usd, a.wl, a.fm, a.gov, a.bb, daoConfig({ ...DEFAULT_SETTINGS, ...settings }), []);
  };

  for (const over of [
    { baseRateBps: 0 }, { poddSharePct: 0 }, { minSoftCap: 0 }, { endorserVotesForFundingPass: 51 },
    { maturationPeriod: 3650 * DAY + 1 },
  ]) {
    it(`FundingManagerContract rejects ${JSON.stringify(over)}`, async () => {
      await expectError(deployFm(over), "InvalidSettings");
    });
  }

  it("accepts the bounds themselves", async () => {
    await deployFm({ endorserVotesForFundingPass: 50, maturationPeriod: 3650 * DAY });
    await deployGov({ endorserVotesForCeoPass: 50 });
    await deployDao({}, { maxPriceAge: 7 * DAY });
  });

  it("GovernanceManager rejects an application floor above the board size", async () => {
    await expectError(deployGov({ endorserVotesForCeoPass: 51 }), "InvalidSettings");
  });

  it("INVTRON_DAO rejects a price age above 7 days", async () => {
    await expectError(deployDao({}, { maxPriceAge: 7 * DAY + 1 }), "InvalidSettings");
  });

  for (const key of ["feed", "usd", "wl", "fm", "gov", "bb"]) {
    it(`INVTRON_DAO rejects a ${key} address without code`, async () => {
      await expectError(deployDao({ [key]: ctx.signers[5].address }), "InvalidAddress");
    });
  }

  it("emits an event for each initial Endorser when it is seated", async () => {
    const endorsers = [ctx.signers[1].address, ctx.signers[2].address];
    const G = await ethers.getContractFactory("GovernanceManager");
    const gov = await G.deploy(ctx.deployer.address, endorsers, governanceConfig(DEFAULT_SETTINGS));
    const dao = await deployDao({ gov: gov.address });
    const rec = await (await gov.setDao(dao.address)).wait();
    const seated = eventsOf(gov, rec, "InitialEndorserSeated");
    expect(seated.map((e) => e.args.endorser)).to.deep.equal(endorsers);
    for (const e of seated) {
      expect(e.args.barInv.toString()).to.equal((await gov.endorserBarInv(e.args.endorser)).toString());
    }
  });
});

describe("RV09 DEPLOY: deploy script checks", function () {
  let ctx;
  before(async () => { ctx = await deployDaoFixture({ endorserCount: 3 }); });

  const expected = () => fundingConfig(DEFAULT_SETTINGS);
  const fresh = async (name, ...args) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.deployed();
    return c;
  };
  const attach = (kind, contract, signer = ctx.deployer.address, cfg = expected()) =>
    failure(checks.assertAttachable(kind, contract, signer, cfg));

  it("accepts fresh, unwired contracts of the deployer with the validated settings", async () => {
    expect(await attach("WhitelistManager", await fresh("WhitelistManager"))).to.equal("");
    expect(await attach("InvUsdToken", await fresh("InvUsdToken"))).to.equal("");
    expect(await attach("FundingManagerContract", await fresh("FundingManagerContract", expected()))).to.equal("");
  });

  it("rejects an address without code", async () => {
    for (const [kind, name] of [["WhitelistManager", "WhitelistManager"], ["InvUsdToken", "InvUsdToken"], ["FundingManagerContract", "FundingManagerContract"]]) {
      const c = (await ethers.getContractFactory(name)).attach(ctx.signers[5].address).connect(ctx.deployer);
      expect(await attach(kind, c)).to.match(/No contract/);
    }
  });

  it("rejects another deployer or owner", async () => {
    const other = ctx.signers[1].address;
    expect(await attach("WhitelistManager", await fresh("WhitelistManager"), other)).to.match(/deployer mismatch/);
    expect(await attach("InvUsdToken", await fresh("InvUsdToken"), other)).to.match(/owner mismatch/);
  });

  it("rejects contracts already wired to a DAO", async () => {
    expect(await attach("WhitelistManager", ctx.whitelist)).to.match(/dao mismatch/);
    expect(await attach("InvUsdToken", ctx.invUsd)).to.match(/owner mismatch/);
    expect(await attach("FundingManagerContract", ctx.fundingMgr)).to.match(/dao mismatch/);
  });

  it("rejects a funding manager that differs in any immutable setting", async () => {
    const fm = await fresh("FundingManagerContract", expected());
    for (let i = 0; i < expected().length; i++) {
      const cfg = expected();
      cfg[i] = Number(cfg[i]) + 1;
      expect(await attach("FundingManagerContract", fm, ctx.deployer.address, cfg), `field ${i}`).to.match(/mismatch/);
    }
  });

  it("reads the verifier appointments back", async () => {
    const [a, b] = [ctx.signers[1].address, ctx.signers[2].address];
    await ctx.whitelist.setVerifier(a, true);
    await checks.assertVerifiersAppointed(ctx.whitelist, [a]);
    expect(await failure(checks.assertVerifiersAppointed(ctx.whitelist, [a, b]))).to.match(/not appointed/);
  });

  it("requires at least one distinct verifier on mainnet", () => {
    const e = Array.from({ length: 26 }, () => ethers.Wallet.createRandom().address);
    const v = ethers.Wallet.createRandom().address;
    const env = {
      _priceFeedAddress: ethers.Wallet.createRandom().address, _initialCeo: e[0], _treasuryOwner: e[1], _initialEndorsers: e.join(","),
      _minForVoters: "200", _minCeoVoters: "200", _endorserVotesForCeoPass: "14", _endorserVotesForFundingPass: "14",
      _baseRateBps: "5", _maxRateBps: "50", _maturationDays: "365", _poddSharePct: "22", _minCountedHoldingUsd: "500000000",
      _minSoftCap: "1000000000", _minDaoShareBps: "500", _maxDaoShareBps: "1000", _minValidPrice: "1000000000000", _maxPriceAge: "86400", _yearlyMintCapBps: "500",
      _conversionFeeBps: "100", _minSeatSupportUsd: "10000000000000000000000", _ceoRemovalVotes: "10",
      _minCeoVoteValueUsd: "100000000000000000000", _nonVotingWallets: e[2],
      _stablecoin: checks.MAINNET_STABLECOIN, _uniswapV2Factory: checks.MAINNET_UNISWAP_V2_FACTORY,
    };
    const check = (verifiers) => () => checks.mainnetSettings({ ...env, _verifiers: verifiers }, e[2]);
    expect(check(v)().verifiers).to.deep.equal([v]);
    expect(check(undefined)).to.throw(/_verifiers is required/);
    expect(check(" , ")).to.throw(/At least one/);
    expect(check(Z)).to.throw(/zero/i);
    expect(check(`${v},${v}`)).to.throw(/Duplicate/);
  });

  it("gives both deploy scripts the same address keys", () => {
    const c = { address: "0x1" };
    const info = checks.addressInfo({ dao: c, invUsd: c, whitelist: c, fundingMgr: c, governance: c, buyback: c });
    expect(Object.keys(info)).to.deep.equal(["INVTRON_DAO_CONTRACT", "InvUsdToken", "WhitelistManager", "FundingManager", "GovernanceManager", "BuybackManager"]);
  });

  it("pins the chain id of the live networks", () => {
    expect(config.networks.mainnet.chainId).to.equal(1);
    expect(config.networks.sepolia.chainId).to.equal(11155111);
  });
});
