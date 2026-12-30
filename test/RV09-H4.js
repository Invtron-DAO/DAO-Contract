const { ethers } = require("hardhat");
const { expect } = require("chai");
const fx = require("./fixtures");

const E = (x) => ethers.utils.parseUnits(String(x), 18);
const PRICE = 20000000n; // $0.20, 8 decimals
const MIN = 500e6; // $500, USD(6): 2,500 INV at $0.20

/// Mainnet-like voter settings at $0.20 / INV, with one open request (soft cap `soft`, USD(6)).
async function setup(soft = 1000e6, settings = {}) {
  const ctx = await fx.deployDaoFixture({
    settings: { feedPrice: PRICE, minCountedHoldingUsd: MIN, ...settings },
    endorserHoldingInv: "50001",
  });
  await ctx.dao.approve(ctx.dao.address, E(1000));
  await ctx.fundingMgr.createFundingRequest(fx.fundingDetails({ softCapAmount: soft, hardCapAmount: 2000e6 }));
  await fx.endorseFunding(ctx, 0);
  return ctx;
}

async function counts(fundingMgr) {
  return [(await fundingMgr.forVoterCount(0)).toNumber(), (await fundingMgr.totalVoterCount(0)).toNumber()];
}

describe("RV09 H4: a voter counts by its holding, not by the value of its vote", function () {
  this.timeout(120000);

  it("a fresh wallet holding $500 of INV counts, one holding less does not", async function () {
    const ctx = await setup();
    const { fundingMgr } = ctx;
    expect((await fundingMgr.MIN_COUNTED_HOLDING_USD()).toNumber()).to.equal(MIN);
    const [under] = await fx.makeVoters(ctx, 1, "2499.999999", "under");
    await fx.castVote(fundingMgr, under, 0, under.address, true);
    expect(await counts(fundingMgr)).to.deep.equal([0, 0]);
    const [exact] = await fx.makeVoters(ctx, 1, "2500", "exact");
    await fx.castVote(fundingMgr, exact, 0, exact.address, true);
    expect(await counts(fundingMgr)).to.deep.equal([1, 1]);
    const [against] = await fx.makeVoters(ctx, 1, "2500", "against");
    await fx.castVote(fundingMgr, against, 0, against.address, false);
    expect(await counts(fundingMgr)).to.deep.equal([1, 2]);
  });

  it("99,999 fresh INV at $0.20 (under $10 of vote value) is counted", async function () {
    const ctx = await setup();
    const { fundingMgr } = ctx;
    const [w] = await fx.makeVoters(ctx, 1, "99999", "small");
    await fx.castVote(fundingMgr, w, 0, w.address, true);
    expect((await fundingMgr.raisedAmount(0)).toNumber()).to.equal(9999900); // $9.9999 at 0.05%
    expect(await counts(fundingMgr)).to.deep.equal([1, 1]);
  });

  it("200 wallets at the minimum meet minForVoters; the raised amount still comes from the rates", async function () {
    const ctx = await setup(50e6, { minForVoters: 200 });
    const { fundingMgr } = ctx;
    const wallets = await fx.makeVoters(ctx, 200, "2500", "min");
    for (const w of wallets) await fx.castVote(fundingMgr, w, 0, w.address, true);
    expect(await counts(fundingMgr)).to.deep.equal([200, 200]);
    // 200 x $500 x 0.05%, plus the few seconds of age of each balance
    const raised = (await fundingMgr.raisedAmount(0)).toNumber();
    expect(raised).to.be.within(50e6, 50.01e6);
    await fx.toAfterVoting(fundingMgr, 0);
    await fundingMgr.releaseFundingRequest(0);
    await fundingMgr.mintTokensForFundingRequest(0);
    expect((await ctx.invUsd.balanceOf(ctx.deployer.address)).toString()).to.equal(E(raised / 1e6).toString());
  });

  it("the constructor rejects a zero minimum", async function () {
    const F = await ethers.getContractFactory("FundingManagerContract");
    const cfg = fx.fundingConfig({ ...fx.DEFAULT_SETTINGS, minCountedHoldingUsd: 0 });
    await fx.expectError(F.deploy(cfg), "InvalidSettings");
  });
});
