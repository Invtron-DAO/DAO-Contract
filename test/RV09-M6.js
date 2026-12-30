// RV09 M6 (TOK-1, FND-2): when tokens arrive, the holding time already in the wallet counts as at most the
// maturation period, so an old balance cannot mature newly received tokens at once.
const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, increaseTime, now, DEFAULT_SETTINGS } = require("./fixtures");

const DAY = 86400;
const PERIOD = DEFAULT_SETTINGS.maturationPeriod; // 360 days
const E = (n) => ethers.utils.parseUnits(String(n), 18);

/// Seconds `who`'s balance counts as held, at the latest block.
async function held(dao, who) {
  return (await now()) - (await dao.balanceAge(who.address)).toNumber();
}

/// Timestamp of the block that mined `tx`.
async function minedAt(tx) {
  const { blockNumber } = await (await tx).wait();
  return (await ethers.provider.getBlock(blockNumber)).timestamp;
}

describe("RV09 M6: holding time beyond the maturation period is not banked", function () {
  it("reads the maturation period from the funding manager", async function () {
    const { dao, fundingMgr } = await deployDaoFixture({ settings: { maturationPeriod: 90 * DAY } });
    expect((await dao.MATURATION_PERIOD()).toNumber()).to.equal(90 * DAY);
    expect((await fundingMgr.MATURATION_PERIOD()).toNumber()).to.equal(90 * DAY);
  });

  it("blends a long-held wallet that receives twice its balance (PoC: all 30 INV voted at the top rate)", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, mockFeed, deployer } = ctx;
    const [old] = await makeVoters(ctx, 1, "10", "m6-old");
    await increaseTime(1080 * DAY);
    await mockFeed.pushRound(1000n * 10n ** 8n, await now());
    await ctx.verify(deployer.address);
    await dao.transfer(old.address, E(20));
    const [fresh] = await makeVoters(ctx, 1, "30", "m6-new");

    // 10 INV counted as 360 days and 20 new INV: 120 days
    expect(await held(dao, old)).to.be.closeTo(PERIOD / 3, 5);

    const id = await openFundingRequest(ctx, { softCapAmount: 2000e6, hardCapAmount: 4000e6 });
    await castVote(fundingMgr, old, id, old.address, true);
    await castVote(fundingMgr, fresh, id, fresh.address, true);
    const a = (await fundingMgr.votingPowerAtVote(id, old.address)).toNumber();
    const b = (await fundingMgr.votingPowerAtVote(id, fresh.address)).toNumber();
    // $30,000 at 20 bps (120 of 360 days between 5 and 50 bps); the fresh wallet stays at 5 bps
    expect(a).to.equal(60e6);
    expect(b).to.equal(15e6);
  });

  it("puts a fully matured wallet that receives an equal amount at half the period", async function () {
    const ctx = await deployDaoFixture();
    const [w] = await makeVoters(ctx, 1, "10", "m6-half");
    await increaseTime(720 * DAY);
    await ctx.dao.transfer(w.address, E(10));
    expect(await held(ctx.dao, w)).to.equal(PERIOD / 2);
  });

  it("averages a wallet younger than the period as before", async function () {
    const ctx = await deployDaoFixture();
    const { dao, deployer } = ctx;
    const w = ethers.Wallet.createRandom();
    const t0 = await minedAt(dao.connect(deployer).transfer(w.address, E(10)));
    await increaseTime(200 * DAY);
    const t1 = await minedAt(dao.connect(deployer).transfer(w.address, E(30)));
    const expected = ethers.BigNumber.from(t0).mul(10).add(ethers.BigNumber.from(t1).mul(30)).div(40);
    expect((await dao.balanceAge(w.address)).toString()).to.equal(expected.toString());
  });

  it("still resets the age when a wallet is emptied", async function () {
    const ctx = await deployDaoFixture();
    const { dao, deployer } = ctx;
    const [w] = await makeVoters(ctx, 1, "10", "m6-empty");
    await increaseTime(720 * DAY);
    await dao.connect(w).transfer(deployer.address, E(10));
    expect((await dao.balanceAge(w.address)).toNumber()).to.equal(0);
    const t = await minedAt(dao.transfer(w.address, E(1)));
    expect((await dao.balanceAge(w.address)).toNumber()).to.equal(t);
  });
});
