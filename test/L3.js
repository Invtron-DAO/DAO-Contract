const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, fundingDetails, timeTo, expectError, increaseTime } = require("./fixtures");

describe("L-3: id checks and fee rule", function () {
  it("every funding function rejects ids that were never created", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr, deployer } = ctx;
    const id = await openFundingRequest(ctx);
    const bad = id + 1;
    await expectError(fundingMgr.voteOnFundingByEndorser(bad), "InvalidFundingId");
    await expectError(fundingMgr.expireFundingRequest(bad), "InvalidFundingId");
    await expectError(fundingMgr.voteOnFundingByUser(bad, true, deployer.address), "InvalidFundingId");
    await expectError(fundingMgr.finalizeFundingRequest(bad), "InvalidFundingId");
    await expectError(fundingMgr.rejectFundingRequest(bad, ethers.constants.HashZero), "InvalidFundingId");
    await expectError(fundingMgr.releaseFundingRequest(bad), "InvalidFundingId");
    await expectError(fundingMgr.mintTokensForFundingRequest(bad), "InvalidFundingId");
    await expectError(fundingMgr.claimReward(bad), "InvalidFundingId");
    await expectError(fundingMgr.claimDelegateReward(bad), "InvalidFundingId");
    // the old bug: expiring a ghost id wrote Defeated and emitted an event
    expect((await fundingMgr.fundingStatus(bad)).toString()).to.equal("0");
  });

  it("CEO application functions reject id 0 and ids not yet created", async function () {
    const { dao, gov, signers, verify } = await deployDaoFixture();
    const c = signers[1];
    await verify(c.address);
    await dao.transfer(c.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(c).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(c).applyForCeo(); // id 1
    for (const bad of [0, 2]) {
      await expectError(gov.voteOnCeoByEndorser(bad), "InvalidCeoApplicationId");
      await expectError(gov.expireCeoApplication(bad), "InvalidCeoApplicationId");
      await expectError(gov.voteOnCeoByUser(bad, true, signers[2].address), "InvalidCeoApplicationId");
      await expectError(gov.finalizeCeoVote(bad), "InvalidCeoApplicationId");
    }
    await gov.voteOnCeoByEndorser(1); // the real id still works
  });

  describe("fees from vote-locked tokens", function () {
    async function lockedHolder() {
      const ctx = await deployDaoFixture();
      const { dao, gov, fundingMgr, verify } = ctx;
      const id = await openFundingRequest(ctx);
      const [w] = await makeVoters(ctx, 1, "100", "feeholder");
      await verify(w.address);
      await castVote(fundingMgr, w, id, w.address, true); // locks the whole balance
      await dao.connect(w).approve(dao.address, ethers.utils.parseUnits("10", 18));
      return { ...ctx, w };
    }

    it("funding request fee", async function () {
      const { fundingMgr, w } = await lockedHolder();
      await expectError(fundingMgr.connect(w).createFundingRequest(fundingDetails()), "FeeNeedsUnlockedTokens");
    });

    it("CEO application fee", async function () {
      const { dao, gov, w } = await lockedHolder();
      await expectError(gov.connect(w).applyForCeo(), "FeeNeedsUnlockedTokens");
    });

    it("Endorser candidate fee", async function () {
      const { dao, gov, w } = await lockedHolder();
      await expectError(gov.connect(w).registerEndorserCandidate(), "FeeNeedsUnlockedTokens");
    });

    it("the fee works again once the lock has expired", async function () {
      const { fundingMgr, w, mockFeed } = await lockedHolder();
      await increaseTime(97 * 3600); // the funding lock runs to the deadline plus the 24h extension allowance
      await mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
      await fundingMgr.connect(w).createFundingRequest(fundingDetails());
    });
  });
});
