const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  DEFAULT_SETTINGS,
  fundingConfig,
  governanceConfig,
  openFundingRequest,
  expectError,
} = require("./fixtures");

describe("SETTINGS (H-1, B-1)", function () {
  it("exposes the defaults", async function () {
    const { dao, gov, fundingMgr } = await deployDaoFixture();
    expect((await gov.ENDORSER_VOTES_FOR_CEO_PASS()).toNumber()).to.equal(3);
    expect((await fundingMgr.ENDORSER_VOTES_FOR_FUNDING_PASS()).toNumber()).to.equal(3);
    expect((await fundingMgr.BASE_RATE_BPS()).toNumber()).to.equal(5);
    expect((await fundingMgr.MAX_RATE_BPS()).toNumber()).to.equal(50);
    expect((await fundingMgr.MATURATION_PERIOD()).toNumber()).to.equal(360 * 86400);
    expect((await fundingMgr.PODD_SHARE_PCT()).toNumber()).to.equal(22);
  });

  it("uses overridden settings", async function () {
    const { dao, gov, fundingMgr } = await deployDaoFixture({
      settings: { endorserVotesForCeoPass: 7, endorserVotesForFundingPass: 5, maxRateBps: 100, poddSharePct: 10 },
    });
    expect((await gov.ENDORSER_VOTES_FOR_CEO_PASS()).toNumber()).to.equal(7);
    expect((await fundingMgr.ENDORSER_VOTES_FOR_FUNDING_PASS()).toNumber()).to.equal(5);
    expect((await fundingMgr.PODD_SHARE_PCT()).toNumber()).to.equal(10);
  });

  it("the funding Endorser threshold decides when a request opens", async function () {
    // Above the majority of the 26-member board (14), so the floor is what opens the request.
    const ctx = await deployDaoFixture({ settings: { endorserVotesForFundingPass: 17 } });
    const id = await openFundingRequest(ctx);
    expect((await ctx.fundingMgr.fundingRequests(id)).endorserVotes.toNumber()).to.equal(17);
  });

  it("rejects invalid settings in the constructors", async function () {
    const F = await ethers.getContractFactory("FundingManagerContract");
    const bad = async (o) => expectError(F.deploy(fundingConfig({ ...DEFAULT_SETTINGS, ...o })), "InvalidSettings");
    await bad({ endorserVotesForFundingPass: 0 });
    await bad({ baseRateBps: 51 });
    await bad({ maxRateBps: 0, baseRateBps: 0 });
    await bad({ maxRateBps: 10001 });
    await bad({ maturationPeriod: 0 });
    await bad({ poddSharePct: 101 });
    await F.deploy(fundingConfig({ ...DEFAULT_SETTINGS, maxRateBps: 10000, poddSharePct: 100 }));

    const ctx = await deployDaoFixture();
    const G = await ethers.getContractFactory("GovernanceManager");
    await expectError(
      G.deploy(ctx.deployer.address, [], governanceConfig({ ...DEFAULT_SETTINGS, endorserVotesForCeoPass: 0 })),
      "InvalidSettings"
    );
  });
});
