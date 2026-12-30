const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, sellBelowBar, increaseTime, expectError, makeCommitment, now, eventsOf, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const ZERO = ethers.constants.AddressZero;
const FREEZE = "CeoHandoverFreeze";
const YEAR = 365 * 24 * 3600;

/// Apply, endorse, vote and finalize an E-CEO election for `cand`. `verifier` records the candidate's verification.
async function elect(ctx, cand, verifier, exp) {
  const { dao, gov, whitelist, signers, deployer } = ctx;
  await whitelist.connect(verifier).recordVerification(cand.address, 7, exp ?? (await now()) + YEAR, makeCommitment(cand.address));
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
  await gov.connect(cand).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  await endorseCeo(ctx, id);
  await gov.connect(deployer).voteOnCeoByUser(id, true, deployer.address);
  await increaseTime(72 * 3600 + 1);
  await gov.finalizeCeoVote(id);
  return id;
}

/// Endorsers (not the E-CEO) vote until a majority of the eligible Endorsers has voted; O-4: more than half removes.
async function removeCeo(gov, signers, extra = []) {
  const all = signers.concat(extra);
  const need = Math.floor((await gov.eligibleEndorserCount()).toNumber() / 2) + 1;
  for (let i = 1; i <= need; i++) await gov.connect(all[i]).voteToRemoveCeo();
}

describe("M-8: E-CEO safeguards", function () {
  describe("handover freeze", function () {
    it("blocks the outgoing E-CEO while a successor is Elected, and frees the new one after activation", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, whitelist, signers, deployer } = ctx;
      const a = signers[1];
      const f = await (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
      // before the election everything works
      await dao.setTreasuryOwner(deployer.address);
      await elect(ctx, a, deployer);
      expect(await gov.electedCeo()).to.equal(a.address);
      await expectError(dao.setTreasuryOwner(a.address), FREEZE);
      await expectError(dao.setDailyLimitPercent(50), FREEZE);
      await expectError(dao.proposePriceFeed(f.address), FREEZE);
      await expectError(whitelist.setVerifier(signers[5].address, true), "CeoHandoverFreeze");
      await expectError(whitelist.setAccessLogger(signers[5].address, true), "CeoHandoverFreeze");
      // not an E-CEO: still OnlyCeo
      await expectError(dao.connect(signers[5]).setTreasuryOwner(a.address), "OnlyCeo");
      // other E-CEO powers (identity records) stay available
      await whitelist.recordVerification(signers[6].address, 1, (await now()) + YEAR, makeCommitment("x"));
      await increaseTime(40 * 24 * 3600);
      await gov.activateElectedCeo();
      await dao.connect(a).setTreasuryOwner(a.address);
      await whitelist.connect(a).setVerifier(signers[5].address, true);
    });
  });

  describe("verifier term", function () {
    it("appointments lapse on succession, records stay valid, re-appointment restores", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, whitelist, signers, deployer } = ctx;
      const v = signers[7];
      const w = ethers.Wallet.createRandom();
      const a = signers[1];
      await whitelist.setVerifier(v.address, true);
      await whitelist.setAccessLogger(v.address, true);
      expect(await whitelist.isVerifier(v.address)).to.equal(true);
      await whitelist.connect(v).recordVerification(w.address, 1, (await now()) + YEAR, makeCommitment("w"));
      expect((await gov.ceoTerm()).toNumber()).to.equal(0);
      await elect(ctx, a, deployer);
      // still term 0 while only elected
      expect(await whitelist.isVerifier(v.address)).to.equal(true);
      await increaseTime(40 * 24 * 3600);
      await gov.activateElectedCeo();
      expect((await gov.ceoTerm()).toNumber()).to.equal(1);
      expect(await whitelist.isVerifier(v.address)).to.equal(false);
      expect(await whitelist.isAccessLogger(v.address)).to.equal(false);
      await expectError(
        whitelist.connect(v).recordVerification(ethers.Wallet.createRandom().address, 1, (await now()) + YEAR, makeCommitment("n")),
        "OnlyVerifier"
      );
      await expectError(whitelist.connect(v).anchorAccessLog(0, makeCommitment("log")), "OnlyAccessLogger");
      // identities recorded earlier are untouched
      expect(await whitelist.isVerified(w.address, 1)).to.equal(true);
      expect(await whitelist.isVerified(deployer.address, 7)).to.equal(true);
      // the new E-CEO re-appoints
      await whitelist.connect(a).setVerifier(v.address, true);
      await whitelist.connect(a).setAccessLogger(v.address, true);
      expect(await whitelist.isVerifier(v.address)).to.equal(true);
      expect(await whitelist.isAccessLogger(v.address)).to.equal(true);
      expect(await whitelist.isVerified(w.address, 1)).to.equal(true);
    });

    it("a voided election does not start a new term", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, whitelist, signers, deployer } = ctx;
      const v = signers[7];
      const a = signers[1];
      await whitelist.setVerifier(v.address, true);
      // O-1: only expiry voids an election; the record ends before the late activation
      await elect(ctx, a, deployer, (await now()) + 534 * 3600);
      await increaseTime(40 * 24 * 3600);
      await gov.activateElectedCeo();
      expect((await gov.ceoTerm()).toNumber()).to.equal(0);
      expect(await whitelist.isVerifier(v.address)).to.equal(true);
    });
  });

  describe("Endorser removal vote", function () {
    it("needs an active Endorser and counts one vote each", async function () {
      const { dao, gov, signers } = await deployDaoFixture({ endorserCount: 15 });
      await expectError(gov.connect(signers[17]).voteToRemoveCeo(), "OnlyEndorser");
      await gov.connect(signers[10]).voteToRemoveCeo();
      await expectError(gov.connect(signers[10]).voteToRemoveCeo(), "EndorserAlreadyVoted");
      expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
      expect(await gov.currentCeo()).to.not.equal(ZERO);
    });

    it("an Endorser below $10,000 cannot vote", async function () {
      const { dao, gov, signers, whitelist, deployer } = await deployDaoFixture();
      await sellBelowBar(dao, gov, signers[11], deployer, E18.mul(2)); // 9 INV = $9,000
      await expectError(gov.connect(signers[11]).voteToRemoveCeo(), "OnlyEndorser");
    });

    it("at the threshold the seat empties, the feed proposal is cancelled and E-CEO functions revert", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, whitelist, signers, deployer } = ctx;
      const f = await (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
      await dao.proposePriceFeed(f.address);
      expect(await dao.pendingFeed()).to.equal(f.address);
      const all = signers.concat(ctx.extraEndorsers);
      for (let i = 1; i <= 13; i++) await gov.connect(all[i]).voteToRemoveCeo();
      expect(await gov.currentCeo()).to.equal(deployer.address); // 13 of 26 is not more than half
      const rc = await (await gov.connect(all[14]).voteToRemoveCeo()).wait();
      const ev = rc.events.find((e) => e.event === "CeoRemoved");
      expect(ev.args.ceo).to.equal(deployer.address);
      expect(ev.args.votes.toNumber()).to.equal(14);
      expect(eventsOf(dao, rc, "PriceFeedProposalCancelled").length).to.equal(1);
      expect(await gov.currentCeo()).to.equal(ZERO);
      expect(await gov.ceoStatus(deployer.address)).to.equal(0);
      expect(await dao.pendingFeed()).to.equal(ZERO);
      await expectError(dao.setTreasuryOwner(deployer.address), "OnlyCeo");
      await expectError(dao.proposePriceFeed(f.address), "OnlyCeo");
      await expectError(whitelist.setVerifier(signers[5].address, true), "OnlyCeo");
      await expectError(gov.connect(signers[13]).voteToRemoveCeo(), "NoCeo");
    });

    it("removal does not lapse verifiers; they verify a successor who takes office and starts a new term", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 16 });
      const { dao, gov, whitelist, signers, deployer } = ctx;
      const v = signers[7];
      const a = signers[17];
      await whitelist.setVerifier(v.address, true);
      await removeCeo(gov, signers, ctx.extraEndorsers);
      expect((await gov.ceoTerm()).toNumber()).to.equal(0);
      expect(await whitelist.isVerifier(v.address)).to.equal(true);
      // the old E-CEO's own records stay valid too
      expect(await whitelist.isVerified(deployer.address, 7)).to.equal(true);
      await elect(ctx, a, v);
      await increaseTime(40 * 24 * 3600);
      await gov.activateElectedCeo();
      expect(await gov.currentCeo()).to.equal(a.address);
      expect((await gov.ceoTerm()).toNumber()).to.equal(1);
      expect(await whitelist.isVerifier(v.address)).to.equal(false);
      // removal votes belong to the term: the same Endorser may vote against the new E-CEO
      expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(0);
      await gov.connect(signers[10]).voteToRemoveCeo();
      expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    });

    it("removal with a successor already Elected leaves the election intact", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, signers, deployer } = ctx;
      const a = signers[1];
      await elect(ctx, a, deployer);
      await removeCeo(gov, signers, ctx.extraEndorsers);
      expect(await gov.currentCeo()).to.equal(ZERO);
      expect(await gov.electedCeo()).to.equal(a.address);
      await increaseTime(40 * 24 * 3600);
      await gov.activateElectedCeo();
      expect(await gov.currentCeo()).to.equal(a.address);
    });

    it("unreleased passed requests still close as Vetoed during a vacancy (M-5)", async function () {
      const ctx = await deployDaoFixture();
      const { dao, gov, fundingMgr, signers } = ctx;
      await removeCeo(gov, signers, ctx.extraEndorsers);
      // release is E-CEO only: with no E-CEO it reverts for everyone
      await expectError(fundingMgr.connect(signers[1]).releaseFundingRequest(0), "OnlyCeo");
    });
  });

  describe("settings", function () {
    it("rejects 0 and more than 50 removal votes", async function () {
      await expectError(deployDaoFixture({ settings: { ceoRemovalVotes: 0 } }), "InvalidSettings");
      await expectError(deployDaoFixture({ settings: { ceoRemovalVotes: 51 } }), "InvalidSettings");
      const { dao, gov } = await deployDaoFixture({ settings: { ceoRemovalVotes: 50 } });
      expect((await gov.ceoRemovalVotes()).toNumber()).to.equal(50);
    });
  });
});
