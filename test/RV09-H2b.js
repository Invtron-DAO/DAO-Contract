const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture,
  expectError,
  makeVoters,
  increaseTime,
  timeTo,
  openFundingRequest,
  fundingDetails,
  castVote,
  now,
  ROLE_ENDORSER,
} = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const inv = (n) => E18.mul(n);
const LOCK = 30 * 24 * 3600;
const MIN_USD = E18.mul(10000).toBigInt(); // $10,000 = 10 INV

/// Six Endorsers, `n` registered candidates (11 INV each) and `supporters` wallets of 10 INV.
async function setup({ n = 2, supporters = 1, settings = {} } = {}) {
  const ctx = await deployDaoFixture({ endorserCount: 6, settings: { minSeatSupportUsd: MIN_USD, ...settings } });
  const cands = await makeVoters(ctx, n, "11", "h2b-cand");
  for (const c of cands) {
    await ctx.verify(c.address, ROLE_ENDORSER);
    await ctx.dao.connect(c).approve(ctx.dao.address, inv(1));
    await ctx.gov.connect(c).registerEndorserCandidate();
  }
  const backers = await makeVoters(ctx, supporters, "10", "h2b-backer");
  return { ...ctx, cands, backers };
}

/// Vote for `c` and seat it; returns the seating time.
async function seat(ctx, backer, c) {
  await ctx.dao.connect(backer).voteForEndorser(c.address);
  await ctx.gov.challengeEndorser(c.address);
  return now();
}

describe("RV09 H2b: support is locked for 30 days after a seating", function () {
  it("one supporter cannot seat a second candidate with the same tokens", async function () {
    const ctx = await setup({ n: 2 });
    const { dao, gov, fundingMgr, cands, backers, deployer } = ctx;
    const [a, b] = cands;
    const [v] = backers;
    const at = await seat(ctx, v, a);
    expect((await dao.supportLockedUntil(a.address)).toNumber()).to.equal(at + LOCK);
    expect((await dao.SUPPORT_LOCK_PERIOD()).toNumber()).to.equal(LOCK);

    // The vote cannot move, nor be recast to look like a late one.
    await expectError(dao.connect(v).voteForEndorser(b.address), "SupportLocked");
    await expectError(dao.connect(v).voteForEndorser(a.address), "SupportLocked");
    await expectError(gov.challengeEndorser(b.address), "NotEnoughVotes");
    // The tokens cannot move to another wallet, be burned or pay a fee.
    const [other] = await makeVoters(ctx, 1, "0", "h2b-other");
    await expectError(dao.connect(v).transfer(other.address, 1), "TokensLocked");
    await dao.connect(v).approve(deployer.address, inv(1));
    await expectError(dao.transferFrom(v.address, other.address, 1), "TokensLocked");
    await dao.connect(v).approve(dao.address, inv(1));
    await ctx.verify(v.address);
    await expectError(
      fundingMgr.connect(v).createFundingRequest(fundingDetails()),
      "FeeNeedsUnlockedTokens"
    );
    expect((await dao.freeHeadroomTokens(v.address)).toString()).to.equal("0");
    expect((await dao.endorserSupport(a.address)).toString()).to.equal(inv(10).toString());
  });

  it("the lock ends after 30 days", async function () {
    const ctx = await setup({ n: 2 });
    const { dao, gov, cands, backers, deployer } = ctx;
    const [a, b] = cands;
    const [v] = backers;
    const at = await seat(ctx, v, a);
    await timeTo(at + LOCK - 10);
    await expectError(dao.connect(v).voteForEndorser(b.address), "SupportLocked");
    await expectError(dao.connect(v).transfer(deployer.address, 1), "TokensLocked");
    await timeTo(at + LOCK);
    // A seat needs a live price or a recent one (RV09 SEATAGE).
    await ctx.mockFeed.pushRound(1000n * 10n ** 8n, at + LOCK);
    await seat(ctx, v, b);
    expect(await gov.isEndorser(b.address)).to.equal(true);
    expect((await dao.endorserSupport(a.address)).toString()).to.equal("0");
    await timeTo((await dao.supportLockedUntil(b.address)).toNumber());
    await dao.connect(v).transfer(deployer.address, inv(10));
  });

  it("a backer who comes after the seating is not locked, one who left before it neither", async function () {
    const ctx = await setup({ n: 2, supporters: 3 });
    const { dao, cands, backers, deployer } = ctx;
    const [a, b] = cands;
    const [v, gone, late] = backers;
    await dao.connect(gone).voteForEndorser(a.address);
    await dao.connect(gone).voteForEndorser(b.address);
    await seat(ctx, v, a);
    await dao.connect(late).voteForEndorser(a.address);
    await dao.connect(late).voteForEndorser(b.address);
    await dao.connect(late).voteForEndorser(a.address);
    await dao.connect(late).transfer(deployer.address, inv(10));
    await dao.connect(gone).transfer(deployer.address, inv(10));
  });

  it("the lock runs to its end after the candidate leaves, which cannot take a seat again before then", async function () {
    const ctx = await setup({ n: 2 });
    const { dao, gov, cands, backers, deployer } = ctx;
    const [a, b] = cands;
    const [v] = backers;
    const at = await seat(ctx, v, a);
    await gov.connect(a).renounceEndorserShip();
    await expectError(dao.connect(v).voteForEndorser(b.address), "SupportLocked");
    await expectError(dao.connect(v).transfer(deployer.address, 1), "TokensLocked");

    await dao.connect(a).approve(dao.address, inv(1));
    await gov.connect(a).registerEndorserCandidate();
    await expectError(gov.challengeEndorser(a.address), "SupportLockActive");
    await timeTo(at + LOCK);
    await dao.connect(v).transfer(deployer.address, 1);
  });

  it("INV received during the lock adds to the backing weight and is locked with it", async function () {
    const ctx = await setup({ n: 1 });
    const { dao, cands, backers, deployer } = ctx;
    const [a] = cands;
    const [v] = backers;
    await seat(ctx, v, a);
    await dao.transfer(v.address, inv(5));
    expect((await dao.endorserVoterWeight(v.address)).toString()).to.equal(inv(15).toString());
    expect((await dao.endorserSupport(a.address)).toString()).to.equal(inv(15).toString());
    await expectError(dao.connect(v).transfer(deployer.address, 1), "TokensLocked");
  });

  it("locked support still backs a funding ballot, and the longer lock binds", async function () {
    const ctx = await setup({ n: 1 });
    const { dao, fundingMgr, cands, backers, deployer } = ctx;
    const [a] = cands;
    const [v] = backers;
    const at = await seat(ctx, v, a);
    const id = await openFundingRequest(ctx);
    await castVote(fundingMgr, v, id, v.address, true);
    await timeTo((await dao.tokenUnlockTimeForFundingVote(v.address)).toNumber());
    await expectError(dao.connect(v).transfer(deployer.address, 1), "TokensLocked");
    await timeTo(at + LOCK);
    await dao.connect(v).transfer(deployer.address, inv(10));
  });

  it("only the GovernanceManager writes the lock", async function () {
    const { dao, signers } = await setup({ n: 0, supporters: 0 });
    await expectError(dao.lockSupport(signers[1].address), "OnlyGovernance");
  });
});
