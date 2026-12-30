const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo, expectError, endorseCeo } = require("./fixtures");

/// Open a CEO application (id returned) ready for user votes.
async function openCeoApplication(ctx, candidate) {
  const { dao, gov, verify, signers, extraEndorsers } = ctx;
  await verify(candidate.address);
  await dao.transfer(candidate.address, ethers.utils.parseUnits("100", 18));
  await dao.connect(candidate).approve(dao.address, ethers.utils.parseUnits("1", 18));
  await gov.connect(candidate).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  const endorsers = signers.concat(extraEndorsers);
  await endorseCeo(ctx, id);
  return id;
}

describe("M-13: independent CEO and funding locks", function () {
  it("the same tokens back a CEO ballot and a funding ballot; transfers are limited by the larger lock", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const fid = await openFundingRequest(ctx);
    const cid = await openCeoApplication(ctx, signers[1]);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);

    await gov.connect(a).voteOnCeoByUser(cid, true, a.address);
    expect((await dao.lockedBalanceForCeoVote(a.address)).toString()).to.equal(bal.toString());
    // the funding ballot is not blocked by the CEO lock and counts the whole balance
    await castVote(fundingMgr, a, fid, a.address, true);
    expect((await dao.lockedBalanceForFundingVote(a.address)).toString()).to.equal(bal.toString());
    // each lock holds the full balance, the total counts it once
    expect((await dao.totalLockedTokens()).toString()).to.equal(bal.add(await dao.lockedBalanceForCeoVote(b.address)).toString());
    expect((await dao.freeHeadroomTokens(a.address)).toString()).to.equal("0");
    await expectError(dao.connect(a).transfer(b.address, 1), "TokensLocked");
  });

  it("funding then CEO works too, and extra tokens received later stay spendable only above the larger lock", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const fid = await openFundingRequest(ctx);
    const cid = await openCeoApplication(ctx, signers[1]);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);
    await castVote(fundingMgr, a, fid, a.address, true);
    await gov.connect(a).voteOnCeoByUser(cid, true, a.address);
    expect((await dao.lockedBalanceForCeoVote(a.address)).toString()).to.equal(bal.toString());
    const extra = ethers.utils.parseUnits("5", 18);
    await dao.transfer(a.address, extra);
    await dao.connect(a).transfer(b.address, extra); // only the excess moves
    await expectError(dao.connect(a).transfer(b.address, 1), "TokensLocked");
  });

  it("one lock expires while the other is active: the active one still binds and the total follows the larger", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const fid = await openFundingRequest(ctx);
    const cid = await openCeoApplication(ctx, signers[1]);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);
    await castVote(fundingMgr, a, fid, a.address, true);
    // 23.5h later: the funding lock (ends 24h after the voting deadline) still ends before the CEO lock
    await ethers.provider.send("evm_increaseTime", [84600]);
    await ethers.provider.send("evm_mine", []);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    await gov.connect(a).voteOnCeoByUser(cid, true, a.address);
    // funding lock ends first
    await timeTo((await dao.tokenUnlockTimeForFundingVote(a.address)).toNumber());
    expect((await dao.freeTokensForFunding(a.address)).toString()).to.equal(bal.toString());
    expect((await dao.freeHeadroomTokens(a.address)).toString()).to.equal("0");
    await expectError(dao.connect(a).transfer(b.address, 1), "TokensLocked"); // CEO lock still active
    expect((await dao.totalLockedTokens()).toString()).to.equal(bal.toString()); // the reverted transfer left the counters untouched
  });

  it("totalLockedTokens never underflows and returns to 0 once every lock has expired and been cleared", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const fid = await openFundingRequest(ctx);
    const cid = await openCeoApplication(ctx, signers[1]);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);
    await castVote(fundingMgr, a, fid, a.address, true);
    // 23.5h later: the funding lock (ends 24h after the voting deadline) still ends before the CEO lock
    await ethers.provider.send("evm_increaseTime", [84600]);
    await ethers.provider.send("evm_mine", []);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    await gov.connect(a).voteOnCeoByUser(cid, true, a.address);
    expect((await dao.totalLockedTokens()).toString()).to.equal(bal.toString());
    // funding expires first; clearing it leaves the CEO lock (same size) in the total
    await timeTo((await dao.tokenUnlockTimeForFundingVote(a.address)).toNumber());
    await dao.connect(a).unlockYourTokens();
    expect((await dao.lockedBalanceForFundingVote(a.address)).toString()).to.equal("0");
    expect((await dao.totalLockedTokens()).toString()).to.equal(bal.toString());
    // then the CEO lock expires; a transfer clears it and the total is 0
    await timeTo((await dao.tokenUnlockTimeForCeoVote(a.address)).toNumber());
    await dao.connect(a).transfer(b.address, bal);
    expect((await dao.totalLockedTokens()).toString()).to.equal("0");
    await dao.connect(a).unlockYourTokens(); // nothing left, must not underflow
    expect((await dao.totalLockedTokens()).toString()).to.equal("0");
  });

  it("a later, larger funding lock raises the total by the difference only", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const cid = await openCeoApplication(ctx, signers[1]);
    const fid = await openFundingRequest(ctx);
    const [a] = await makeVoters(ctx, 1);
    const bal = await dao.balanceOf(a.address);
    await gov.connect(a).voteOnCeoByUser(cid, true, a.address);
    await dao.transfer(a.address, ethers.utils.parseUnits("7", 18));
    const bal2 = await dao.balanceOf(a.address);
    await castVote(fundingMgr, a, fid, a.address, true);
    expect((await dao.lockedBalanceForFundingVote(a.address)).toString()).to.equal(bal2.toString());
    expect((await dao.totalLockedTokens()).toString()).to.equal(bal2.toString());
    expect(bal2.gt(bal)).to.equal(true);
  });
});
