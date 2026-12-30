const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, expectError, makeVoters, endorseCeo, increaseTime, timeTo, now, ROLE_ENDORSER } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const inv = (n) => E18.mul(n);
const DAY = 24 * 3600;
const LOCK = 30 * DAY;

// G2A-1 / G2-1: a candidate that renounced and took its seat again restarted the lock on its old backers for ever.
describe("RV09 review: a seating cannot be repeated to keep backers locked", function () {
  this.timeout(600000);

  async function setup() {
    const ctx = await deployDaoFixture({ endorserCount: 6, settings: { minSeatSupportUsd: E18.mul(10000).toBigInt() } });
    const [c] = await makeVoters(ctx, 1, "11", "rv-cand");
    const [victim, late] = await makeVoters(ctx, 2, "100", "rv-backer");
    await ctx.verify(c.address, ROLE_ENDORSER);
    const register = async () => {
      await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
      await increaseTime(3601);
      await ctx.dao.connect(c).approve(ctx.dao.address, inv(1));
      await ctx.gov.connect(c).registerEndorserCandidate();
    };
    await register();
    await ctx.dao.connect(victim).voteForEndorser(c.address);
    await ctx.gov.challengeEndorser(c.address);
    const at = await now();
    const leave = async () => {
      await ctx.gov.connect(c).renounceEndorserShip();
      await ctx.dao.transfer(c.address, inv(1)); // the next fee
      await register();
    };
    return { ...ctx, c, victim, late, at, leave };
  }

  it("the candidate cannot take a seat again while its lock runs, so it ends on time", async function () {
    const { dao, gov, c, victim, at, leave, deployer } = await setup();
    await timeTo(at + 29 * DAY);
    await leave();
    await expectError(gov.challengeEndorser(c.address), "SupportLockActive");
    expect((await dao.supportLockedUntil(c.address)).toNumber()).to.equal(at + LOCK);
    await timeTo(at + LOCK);
    await dao.connect(victim).transfer(deployer.address, inv(100));
  });

  it("a later seating does not lock a vote again, but does lock the votes cast since the last one", async function () {
    const { dao, gov, c, victim, late, at, leave, deployer } = await setup();
    await timeTo(at + DAY);
    await dao.connect(late).voteForEndorser(c.address); // after the first seating: not locked by it
    await dao.connect(late).transfer(deployer.address, 1);

    for (let cycle = 0; cycle < 3; cycle++) {
      await timeTo((await dao.supportLockedUntil(c.address)).toNumber());
      await leave();
      await gov.challengeEndorser(c.address);
      await dao.connect(victim).transfer(deployer.address, 1); // served: free at once
      if (cycle === 0) await expectError(dao.connect(late).transfer(deployer.address, 1), "TokensLocked");
      else await dao.connect(late).transfer(deployer.address, 1);
    }

    // recasting is a new vote, which the next seating locks
    await timeTo((await dao.supportLockedUntil(c.address)).toNumber());
    await dao.connect(victim).voteForEndorser(c.address);
    await leave();
    await gov.challengeEndorser(c.address);
    await expectError(dao.connect(victim).transfer(deployer.address, 1), "TokensLocked");
  });
});

// G2A-2: the CEO lock of a ballot in election A outlived A and refused the holder's ballot in the next election.
describe("RV09 review: a ballot in one election does not bar the next", function () {
  this.timeout(600000);
  const HOUR = 3600;

  it("a late voter of election A can vote in B as soon as it opens, once", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, deployer } = ctx;
    const [a, b, holder] = await makeVoters(ctx, 3, "100", "rv-el");
    for (const c of [a, b]) {
      await ctx.verify(c.address);
      await dao.connect(c).approve(dao.address, E18);
      await gov.connect(c).applyForCeo();
    }
    await endorseCeo(ctx, 1);
    const closes = (await gov.ceoApplications(1)).deadline.toNumber();
    await timeTo(closes - 2 * HOUR);
    await gov.connect(holder).voteOnCeoByUser(1, false, holder.address);
    await timeTo(closes);
    await gov.finalizeCeoVote(1);
    await endorseCeo(ctx, 2);
    const unlock = (await dao.tokenUnlockTimeForCeoVote(holder.address)).toNumber();
    expect(unlock).to.be.greaterThan(await now()); // A's lock still runs

    await gov.connect(holder).voteOnCeoByUser(2, false, holder.address);
    expect((await gov.ceoApplications(2)).userVotesAgainst.toString()).to.equal(inv(100).toString());
    // the lock only moved later, still covers the balance, and is counted once
    expect((await dao.tokenUnlockTimeForCeoVote(holder.address)).toNumber()).to.be.greaterThan(unlock);
    expect((await dao.lockedBalanceForCeoVote(holder.address)).toString()).to.equal(inv(100).toString());
    expect((await dao.totalLockedTokens()).toString()).to.equal(inv(100).toString());
    await expectError(dao.connect(holder).transfer(deployer.address, 1), "TokensLocked");
    await expectError(gov.connect(holder).voteOnCeoByUser(2, true, holder.address), "CeoUserAlreadyVoted");
  });
});
