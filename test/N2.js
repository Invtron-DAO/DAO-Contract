const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo, expectError } = require("./fixtures");

async function freshFeed(ctx) {
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
}
const deadlineOf = async (m, id) => (await m.fundingRequests(id)).deadline.toNumber();

describe("N2: a funding lock outlasts the request, including anti-sniping extensions", function () {
  it("tokens that voted cannot be moved to a fresh wallet to vote again after extensions", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: 10, hardCapAmount: 1000 });
    const early = await makeVoters(ctx, 11, "100", "early");
    for (const w of early) await castVote(fundingMgr, w, id, w.address, true);
    const [a, a2] = await makeVoters(ctx, 2, "100", "attacker");
    await castVote(fundingMgr, a, id, a.address, false); // opens at the start of the request
    const d0 = await deadlineOf(fundingMgr, id);
    // Two result flips in the last hour extend the deadline well past a's 73h lock
    const flips = await makeVoters(ctx, 4, "100", "flip");
    await timeTo(d0 - 600);
    await freshFeed(ctx);
    await castVote(fundingMgr, flips[0], id, flips[0].address, false); // 11 - 2 = 9: flips to failed
    await castVote(fundingMgr, flips[1], id, flips[1].address, true); // back to passing (10 - ... )
    const d1 = await deadlineOf(fundingMgr, id);
    expect(d1).to.be.gt(d0);
    // Wait until the old 73h lock end has passed but the extended request is still open
    const lockEnd = (await dao.tokenUnlockTimeForFundingVote(a.address)).toNumber();
    expect(lockEnd).to.be.gte(d0 + 24 * 3600 - 1);
    await timeTo(Math.max(d0 + 2 * 3600, 0));
    await freshFeed(ctx);
    await expectError(dao.connect(a).transfer(a2.address, ethers.utils.parseEther("10")), "TokensLocked");
  });
});
