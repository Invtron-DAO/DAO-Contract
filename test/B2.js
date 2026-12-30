const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  fundingDetails,
  makeVoters,
  castVote,
  toAfterVoting,
  expectError,
  now,
  endorseFunding,
} = require("./fixtures");

const E18 = ethers.BigNumber.from(10).pow(18);
const refreshFeed = async (feed) => feed.pushRound(100000, (await now()) - 3600);

async function feeEvents(dao, tx) {
  const r = await tx.wait();
  return r.logs.filter((l) => l.address === dao.address).map((l) => dao.interface.parseLog(l)).filter((e) => e.name === "ConversionFee");
}

async function setup(settings = {}) {
  const ctx = await deployDaoFixture({ endorserHoldingInv: "11000000", settings: { minValidPrice: 1, feedPrice: 100000, ...settings } });
  const { fundingMgr } = ctx;
  await ctx.dao.approve(ctx.dao.address, E18.mul(200_000));
  await ctx.dao.setDailyLimitPercent(100); // a request takes the limit in force when it is submitted
  await fundingMgr.createFundingRequest(fundingDetails({ softCapAmount: 100e6, hardCapAmount: 300e6, dailyLimitPercent: 100 }));
  const id = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
  await endorseFunding(ctx, id);
  const voters = await makeVoters(ctx, 20, "25000000");
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  await refreshFeed(ctx.mockFeed);
  return { ctx, id };
}

describe("B-2: conversion fee", function () {
  it("default is 1% and the maximum is enforced at deployment", async function () {
    const { dao } = await deployDaoFixture();
    expect((await dao.conversionFeeBps()).toString()).to.equal("100");
    await deployDaoFixture({ settings: { conversionFeeBps: 1000 } });
    await expectError(deployDaoFixture({ settings: { conversionFeeBps: 1001 } }), "InvalidSettings");
  });

  it("splits the minted INV between startup and treasury, counted once toward the cap", async function () {
    const { ctx, id } = await setup();
    const { dao } = ctx;
    const treasury = ctx.signers[9];
    await dao.setTreasuryOwner(treasury.address);
    const usd = (await dao.getExchangeState(id)).remaining.div(10);
    const startupBefore = await dao.balanceOf(ctx.deployer.address);
    const treasuryBefore = await dao.balanceOf(treasury.address);
    const supplyBefore = await dao.totalSupply();
    const tx = await dao.exchangeInvUsdForInv(id, usd);
    const total = (await dao.totalSupply()).sub(supplyBefore);
    const fee = total.div(100);
    expect((await dao.balanceOf(treasury.address)).sub(treasuryBefore).toString()).to.equal(fee.toString());
    expect((await dao.balanceOf(ctx.deployer.address)).sub(startupBefore).toString()).to.equal(total.sub(fee).toString());
    expect((await dao.yearlyMintState()).minted.toString()).to.equal(total.toString());
    const ev = await feeEvents(dao, tx);
    expect(ev.length).to.equal(1);
    expect(ev[0].args.requestId.toString()).to.equal(String(id));
    expect(ev[0].args.treasury).to.equal(treasury.address);
    expect(ev[0].args.feeAmount.toString()).to.equal(fee.toString());
  });

  it("a zero fee mints everything to the startup and emits no fee event", async function () {
    const { ctx, id } = await setup({ conversionFeeBps: 0 });
    const { dao } = ctx;
    const treasury = ctx.signers[9];
    await dao.setTreasuryOwner(treasury.address);
    const usd = (await dao.getExchangeState(id)).remaining.div(10);
    const before = await dao.balanceOf(treasury.address); // an initial Endorser, so not zero
    const tx = await dao.exchangeInvUsdForInv(id, usd);
    expect((await dao.balanceOf(treasury.address)).toString()).to.equal(before.toString());
    expect((await feeEvents(dao, tx)).length).to.equal(0);
  });
});
