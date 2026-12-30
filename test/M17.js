const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo, expectError } = require("./fixtures");

describe("M-17: one ballot per open funding request", function () {
  it("one holder votes on two concurrent requests and the lock end extends", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id1 = await openFundingRequest(ctx);
    const id2 = await openFundingRequest(ctx);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);

    await castVote(fundingMgr, a, id1, a.address, true);
    const unlock1 = await dao.tokenUnlockTimeForFundingVote(a.address);

    await ethers.provider.send("evm_increaseTime", [3600]);
    await ethers.provider.send("evm_mine", []);
    // second ballot while the first lock is still active
    await castVote(fundingMgr, a, id2, a.address, true);
    const unlock2 = await dao.tokenUnlockTimeForFundingVote(a.address);
    expect(unlock2.gt(unlock1)).to.equal(true);

    const r1 = await fundingMgr.fundingRequests(id1);
    const r2 = await fundingMgr.fundingRequests(id2);
    expect(r1.userVotesFor.gt(0)).to.equal(true);
    expect(r2.userVotesFor.toString()).to.equal(r1.userVotesFor.toString());
    expect(await fundingMgr.hasBallot(id2, a.address)).to.equal(true);
    expect((await dao.lockedBalanceForFundingVote(a.address)).toString()).to.equal(bal.toString());

    // transfers stay blocked until the latest unlock, not the first
    await timeTo(unlock1.toNumber());
    await expectError(dao.connect(a).transfer(b.address, 1), "TokensLocked");
    await timeTo(unlock2.toNumber());
    await dao.connect(a).transfer(b.address, 1);
  });

  it("no second ballot on the same request", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id1 = await openFundingRequest(ctx);
    const id2 = await openFundingRequest(ctx);
    const [a] = await makeVoters(ctx, 1);
    await castVote(fundingMgr, a, id1, a.address, true);
    await castVote(fundingMgr, a, id2, a.address, false);
    await expectError(castVote(fundingMgr, a, id1, a.address, false), "FundingUserAlreadyVoted");
    await expectError(castVote(fundingMgr, a, id2, a.address, true), "FundingUserAlreadyVoted");
  });
});
