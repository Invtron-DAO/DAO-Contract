const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture,
  expectError,
  makeVoters,
  openFundingRequest,
  fundingDetails,
  castVote,
  increaseTime,
  ROLE_ENDORSER,
} = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const inv = (n) => E18.mul(n);
const BAR = inv(10); // $10,000 at $1,000 / INV

async function register(ctx, w) {
  await ctx.verify(w.address, ROLE_ENDORSER);
  await ctx.dao.connect(w).approve(ctx.dao.address, inv(10));
  await ctx.gov.connect(w).registerEndorserCandidate();
}

async function seat(ctx, backer, w) {
  await ctx.dao.connect(backer).voteForEndorser(w.address);
  await ctx.gov.challengeEndorser(w.address);
}

const lockOf = async (dao, w) => (await dao.governanceLock(w.address)).toString();

describe("RV09 H2a: an Endorser's bar is locked while it is seated", function () {
  it("one bar stake cannot rotate between Endorsers", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 3 });
    const { dao, gov } = ctx;
    const [a, b] = await makeVoters(ctx, 2, "11", "h2a-rot");
    const [backer] = await makeVoters(ctx, 1, "1", "h2a-rot-backer");
    for (const w of [a, b]) await register(ctx, w);
    await seat(ctx, backer, a);
    expect(await lockOf(dao, a)).to.equal(BAR.toString());
    // The stake cannot be passed on to the next Endorser: only the excess over the bar can leave.
    const all = await dao.balanceOf(a.address);
    await expectError(dao.connect(a).transfer(b.address, all), "TokensLocked");
    await expectError(dao.connect(a).transfer(b.address, all.sub(BAR).add(1)), "TokensLocked");
    await dao.connect(a).approve(backer.address, all);
    await expectError(dao.connect(backer).transferFrom(a.address, b.address, all), "TokensLocked");
    await expectError(dao.connect(a).burn(all), "TokensLocked");
    await dao.connect(a).transfer(b.address, all.sub(BAR));
    expect((await dao.freeHeadroomTokens(a.address)).toString()).to.equal("0");
    expect(await gov.isEligibleEndorser(a.address)).to.equal(true);
  });

  it("the initial Endorsers are locked; an unfunded one can send nothing until it is above the bar", async function () {
    const { dao, gov, deployer, signers } = await deployDaoFixture({ endorserCount: 3, endorserHoldingInv: "4" });
    const w = signers[1];
    expect(await lockOf(dao, w)).to.equal(BAR.toString());
    expect(await gov.isEligibleEndorser(w.address)).to.equal(false);
    await expectError(dao.connect(w).transfer(deployer.address, 1), "TokensLocked");
    await dao.transfer(w.address, inv(6)); // exactly the bar
    expect(await gov.isEligibleEndorser(w.address)).to.equal(true);
    await expectError(dao.connect(w).transfer(deployer.address, 1), "TokensLocked");
    await dao.transfer(w.address, 1);
    await dao.connect(w).transfer(deployer.address, 1);
  });

  it("renouncing frees the bar", async function () {
    const { dao, gov, deployer, signers } = await deployDaoFixture({ endorserCount: 3 });
    const w = signers[1];
    await gov.connect(w).renounceEndorserShip();
    expect(await lockOf(dao, w)).to.equal("0");
    await dao.connect(w).transfer(deployer.address, await dao.balanceOf(w.address));
  });

  it("being displaced frees the bar", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov, deployer } = ctx;
    const [w, backer] = await makeVoters(ctx, 2, "20", "h2a-disp");
    await register(ctx, w);
    const before = await gov.activeEndorserList();
    await seat(ctx, backer, w);
    const after = await gov.activeEndorserList();
    const out = before.filter((x) => !after.includes(x));
    expect(out.length).to.equal(1);
    expect(await lockOf(dao, { address: out[0] })).to.equal("0");
    expect(await lockOf(dao, w)).to.equal(BAR.toString());
    const signers = (await ethers.getSigners()).concat(ctx.extraEndorsers);
    const loser = signers.find((s) => s.address === out[0]);
    await dao.connect(loser).transfer(deployer.address, await dao.balanceOf(loser.address));
  });

  it("the bar, funding and CEO locks overlap, and a fee cannot come out of the bar", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 4 });
    const { dao, gov, fundingMgr, deployer, signers } = ctx;
    const w = signers[1];
    const id = await openFundingRequest(ctx);
    await castVote(fundingMgr, w, id, w.address, true); // the whole 11 INV, bar included
    expect((await dao.lockedBalanceForFundingVote(w.address)).toString()).to.equal(inv(11).toString());
    expect((await dao.totalLockedTokens()).toString()).to.equal(inv(11).toString()); // vote locks only
    await increaseTime(40 * 24 * 3600); // the funding lock has ended, the bar lock has not
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    await increaseTime(3601);
    expect((await dao.freeHeadroomTokens(w.address)).toString()).to.equal(inv(1).toString());
    // 1 INV is free; the $100 fee is 0.1 INV. With the free part gone the fee may not dip into the bar.
    await dao.connect(w).transfer(deployer.address, inv(1));
    await dao.connect(w).approve(dao.address, inv(1));
    await expectError(
      fundingMgr.connect(w).createFundingRequest(fundingDetails()),
      "FeeNeedsUnlockedTokens"
    );
    await gov.connect(w).renounceEndorserShip();
    await fundingMgr.connect(w).createFundingRequest(fundingDetails());
  });

  it("only the GovernanceManager sets the lock", async function () {
    const { dao, signers } = await deployDaoFixture({ endorserCount: 3 });
    await expectError(dao.setGovernanceLock(signers[1].address, 0), "OnlyGovernance");
  });
});
