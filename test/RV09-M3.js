const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, makeVoters, endorseCeo, expectError, eventsOf, sellBelowBar, timeTo, now } = require("./fixtures");

const HOUR = 3600;
const PERIOD = 72 * HOUR;
const MAX_EXTENSION = 24 * HOUR;
const ACTIVE = 1, SUCCEEDED = 2, DEFEATED = 3;
const units = (v) => ethers.utils.parseUnits(v, 18);

async function openElection(settings) {
  const ctx = await deployDaoFixture({ settings });
  const [cand, other] = await makeVoters(ctx, 2, "100", "m3-cand");
  for (const c of [cand, other]) await ctx.verify(c.address);
  const apply = async (c) => {
    await ctx.dao.connect(c).approve(ctx.dao.address, units("1"));
    await ctx.gov.connect(c).applyForCeo();
  };
  await apply(cand);
  await apply(other);
  await endorseCeo(ctx, 1);
  const opened = (await ctx.gov.ceoApplications(1)).deadline.toNumber() - PERIOD;
  return { ...ctx, cand, other, opened };
}

// ECO-6 / CEO-5: elections had a hard 72h deadline, so a last-second ballot could not be answered.
describe("RV09 M3a: anti-sniping for E-CEO elections", function () {
  this.timeout(600000);

  let seq = 0;
  const voter = async (ctx, amount) => (await makeVoters(ctx, 1, amount, `m3a-${seq++}`))[0];
  const vote = async (ctx, w, inFavor) => (await ctx.gov.connect(w).voteOnCeoByUser(1, inFavor, w.address)).wait();
  const deadline = async (ctx) => (await ctx.gov.ceoApplications(1)).deadline.toNumber();
  const statusOf = async (ctx) => (await ctx.gov.ceoApplications(1)).status;
  const extensions = (ctx, rc) => eventsOf(ctx.gov, rc, "CeoDeadlineExtended");

  it("a last-second flipping ballot extends the deadline and the other side can answer", async function () {
    const ctx = await openElection();
    const [def, attacker, answer] = [await voter(ctx, "50"), await voter(ctx, "51"), await voter(ctx, "10")];
    await vote(ctx, def, false);
    const first = await deadline(ctx);
    await timeTo(first - 10);
    const rc = await vote(ctx, attacker, true);
    expect(await deadline(ctx)).to.equal(first + HOUR);
    expect(extensions(ctx, rc)[0].args.newDeadline.toNumber()).to.equal(first + HOUR);
    expect((await ctx.gov.ceoExtensionUsed(1)).toNumber()).to.equal(HOUR);
    expect((await ctx.gov.ceoApplicationDeadline(1)).toNumber()).to.equal(first + HOUR);

    // past the old deadline: not finalisable, and the answer is still accepted
    await timeTo(first + 10);
    await expectError(ctx.gov.finalizeCeoVote(1), "CeoVotingActive");
    await vote(ctx, answer, false);
    expect(await deadline(ctx)).to.equal(first + 2 * HOUR); // flipped back in the new last hour
    await timeTo(first + 2 * HOUR);
    await ctx.gov.finalizeCeoVote(1);
    expect(await statusOf(ctx)).to.equal(DEFEATED);
  });

  it("no extension without a flip, or for a flip before the last hour", async function () {
    const ctx = await openElection();
    const [early, more, less] = [await voter(ctx, "50"), await voter(ctx, "5"), await voter(ctx, "20")];
    const first = await deadline(ctx);
    await timeTo(first - HOUR - 60);
    await vote(ctx, early, true); // flips, but too early
    expect(await deadline(ctx)).to.equal(first);
    await timeTo(first - 60);
    expect(extensions(ctx, await vote(ctx, more, true))).to.be.empty;
    expect(extensions(ctx, await vote(ctx, less, false))).to.be.empty;
    expect(await deadline(ctx)).to.equal(first);
    await timeTo(first);
    await ctx.gov.finalizeCeoVote(1);
    expect(await statusOf(ctx)).to.equal(SUCCEEDED);
  });

  it("reaching the minimum voters in the last hour is a flip", async function () {
    const ctx = await openElection({ minCeoVoters: 2 });
    const [a, b] = [await voter(ctx, "10"), await voter(ctx, "10")];
    await vote(ctx, a, true);
    const first = await deadline(ctx);
    await timeTo(first - 10);
    await vote(ctx, b, true);
    expect(await deadline(ctx)).to.equal(first + HOUR);
  });

  it("extends at most 24 hours in total, and tokens stay locked until the latest close", async function () {
    const ctx = await openElection();
    // 1 for, then 2 against, 2 for, ...: every ballot flips the result
    const voters = [await voter(ctx, "1")];
    for (let i = 1; i < 26; i++) voters.push(await voter(ctx, "2"));
    const first = await deadline(ctx);
    const latest = first + MAX_EXTENSION;
    // an early ballot is locked for the longest the election can run, past the plain 73h lock
    const early = await voter(ctx, "0.1");
    await vote(ctx, early, false);
    expect((await ctx.dao.tokenUnlockTimeForCeoVote(early.address)).toNumber()).to.equal(latest);

    for (let i = 0; i < voters.length; i++) {
      const end = await deadline(ctx);
      await timeTo(end - 10);
      await vote(ctx, voters[i], i % 2 === 0);
      expect(await deadline(ctx)).to.equal(Math.min(end + HOUR, latest));
      expect((await ctx.dao.tokenUnlockTimeForCeoVote(voters[i].address)).toNumber()).to.be.at.least(latest);
    }
    expect((await ctx.gov.ceoExtensionUsed(1)).toNumber()).to.equal(MAX_EXTENSION);
    expect(await deadline(ctx)).to.equal(latest);

    await timeTo(ctx.opened + 74 * HOUR); // past 73h after the early ballot
    await expectError(ctx.dao.connect(early).transfer(ctx.other.address, 1), "TokensLocked");
    // one election at a time holds through the extension
    await expectError(ctx.gov.connect(ctx.signers[1]).voteOnCeoByEndorser(2), "ElectionNotFinalized");
    await timeTo(latest);
    await ctx.dao.connect(early).transfer(ctx.other.address, 1);
    await ctx.gov.finalizeCeoVote(1);
    await ctx.gov.connect(ctx.signers[1]).voteOnCeoByEndorser(2);
    expect((await ctx.gov.ceoApplications(2)).endorserVotes.toNumber()).to.equal(1);
  });

  it("the verification record must cover the longest extension", async function () {
    const ctx = await deployDaoFixture();
    const [cand] = await makeVoters(ctx, 1, "100", "m3-record");
    const base = 2 * PERIOD + 360 * HOUR;
    await ctx.verify(cand.address, 7, (await now()) + base + HOUR);
    await ctx.dao.connect(cand).approve(ctx.dao.address, units("1"));
    await expectError(ctx.gov.connect(cand).applyForCeo(), "CeoRecordEndsTooSoon");
    await ctx.verify(cand.address, 7, (await now()) + base + MAX_EXTENSION + HOUR);
    await ctx.gov.connect(cand).applyForCeo();
  });
});

// CEO-6: nothing could stop an elected successor during the 15-day activation delay.
describe("RV09 M3b: the Endorsers can void an elected successor", function () {
  this.timeout(600000);

  const DELAY = 360 * HOUR;
  const NONE = 0, ELECTED = 2;

  // 26 eligible Endorsers: a majority is 14. The deployer is the sitting E-CEO and Endorser 0.
  const endorser = (ctx, i) => ctx.signers.concat(ctx.extraEndorsers)[i];
  const cast = async (ctx, from, to) => {
    for (let i = from; i < to; i++) await ctx.gov.connect(endorser(ctx, i)).voteToVoidElectedCeo();
  };
  const counted = async (ctx) => (await ctx.gov.electedCeoVoidVotesCounted()).toNumber();

  async function finish(ctx, id) {
    const [v] = await makeVoters(ctx, 1, "1", `m3b-voter-${id}`); // fresh: an earlier ballot is still locked
    await ctx.gov.connect(v).voteOnCeoByUser(id, true, v.address);
    await timeTo((await ctx.gov.ceoApplications(id)).deadline.toNumber());
    await ctx.gov.finalizeCeoVote(id);
  }

  async function elect(settings, endorserCount) {
    const ctx = await deployDaoFixture({ settings, endorserCount });
    const [cand, other] = await makeVoters(ctx, 2, "100", "m3b-cand");
    for (const c of [cand, other]) await ctx.verify(c.address);
    Object.assign(ctx, { cand, other });
    await apply(ctx, cand);
    await endorseCeo(ctx, 1);
    await finish(ctx, 1);
    expect(await ctx.gov.electedCeo()).to.equal(cand.address);
    return ctx;
  }

  async function apply(ctx, c) {
    await ctx.mockFeed.pushRound(1000n * 10n ** 8n, await now());
    await ctx.dao.connect(c).approve(ctx.dao.address, units("1"));
    await ctx.gov.connect(c).applyForCeo();
  }

  async function newFeed(ctx) {
    const Feed = await ethers.getContractFactory("MockV3Aggregator");
    return Feed.deploy(8, 1000n * 10n ** 8n);
  }

  it("a majority voids the successor and the sitting E-CEO continues unfrozen", async function () {
    const ctx = await elect();
    const { gov, dao, cand, other, deployer } = ctx;
    const feed = await newFeed(ctx);
    await expectError(dao.proposePriceFeed(feed.address), "CeoHandoverFreeze");

    await cast(ctx, 0, 13);
    expect(await counted(ctx)).to.equal(13);
    expect(await gov.electedCeo()).to.equal(cand.address);
    await expectError(gov.enactElectedCeoVoid(), "VoidNotReached");

    const rc = await (await gov.connect(endorser(ctx, 13)).voteToVoidElectedCeo()).wait();
    const [ev] = eventsOf(gov, rc, "ElectedCeoVoidedByEndorsers");
    expect(ev.args.ceo).to.equal(cand.address);
    expect(ev.args.votes.toNumber()).to.equal(14);
    expect(eventsOf(gov, rc, "ElectedCeoVoided")[0].args.ceo).to.equal(cand.address);
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
    expect((await gov.electedCeoTimestamp()).toNumber()).to.equal(0);
    expect(await gov.ceoStatus(cand.address)).to.equal(NONE);
    expect((await gov.activeCeoApplication(cand.address)).toNumber()).to.equal(0);
    expect(await gov.currentCeo()).to.equal(deployer.address);
    expect(await counted(ctx)).to.equal(0);
    await expectError(gov.activateElectedCeo(), "NoElectedCeo");
    await dao.proposePriceFeed(feed.address);
    await apply(ctx, other);
    await apply(ctx, cand);
  });

  it("a majority below the minimum does not void", async function () {
    // 12 Endorsers: a majority is 7, the minimum 10
    const ctx = await elect({ ceoRemovalVotes: 10 }, 12);
    await cast(ctx, 0, 9);
    expect(await ctx.gov.electedCeo()).to.equal(ctx.cand.address);
    await expectError(ctx.gov.enactElectedCeoVoid(), "VoidNotReached");
    await cast(ctx, 9, 10);
    expect(await ctx.gov.electedCeo()).to.equal(ethers.constants.AddressZero);
  });

  it("only eligible Endorsers vote, once, and votes can be withdrawn", async function () {
    const ctx = await elect();
    const { gov, cand } = ctx;
    await expectError(gov.connect(cand).voteToVoidElectedCeo(), "OnlyEndorser");
    await cast(ctx, 0, 13);
    await expectError(gov.connect(endorser(ctx, 0)).voteToVoidElectedCeo(), "EndorserAlreadyVoted");
    const epoch = await gov.electionEpoch();
    expect(await gov.electedCeoVoidVoted(epoch, endorser(ctx, 0).address)).to.equal(true);
    const rc = await (await gov.connect(endorser(ctx, 0)).withdrawElectedCeoVoidVote()).wait();
    expect(eventsOf(gov, rc, "ElectedCeoVoidVoteWithdrawn")[0].args.votes.toNumber()).to.equal(12);
    expect(await gov.electedCeoVoidVoted(epoch, endorser(ctx, 0).address)).to.equal(false);
    await expectError(gov.connect(endorser(ctx, 0)).withdrawElectedCeoVoidVote(), "NoRemovalVote");
    await cast(ctx, 13, 14);
    expect(await counted(ctx)).to.equal(13);
    expect(await gov.electedCeo()).to.equal(cand.address);
  });

  it("anyone can enact it when the eligible count falls", async function () {
    const ctx = await elect();
    const { gov, dao, deployer } = ctx;
    await cast(ctx, 0, 13);
    await sellBelowBar(dao, gov, endorser(ctx, 20), deployer, units("11"));
    await gov.connect(ctx.other).enactElectedCeoVoid(); // 13 of 25
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
  });

  it("only during the activation delay", async function () {
    const ctx = await elect();
    const { gov, cand } = ctx;
    await cast(ctx, 0, 13);
    await timeTo((await gov.electedCeoTimestamp()).toNumber() + DELAY);
    await expectError(gov.connect(endorser(ctx, 13)).voteToVoidElectedCeo(), "ActivationDelayOver");
    await expectError(gov.enactElectedCeoVoid(), "ActivationDelayOver");
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(cand.address);
    await expectError(gov.connect(endorser(ctx, 13)).voteToVoidElectedCeo(), "NoElectedCeo");
    await expectError(gov.connect(endorser(ctx, 0)).withdrawElectedCeoVoidVote(), "NoElectedCeo");
  });

  it("votes do not carry over to the next elected successor", async function () {
    for (const end of ["activated", "voided"]) {
      const ctx = await elect();
      const { gov, other } = ctx;
      await cast(ctx, 0, 13);
      if (end === "voided") {
        await cast(ctx, 13, 14);
      } else {
        await timeTo((await gov.electedCeoTimestamp()).toNumber() + DELAY);
        await gov.activateElectedCeo();
      }
      await apply(ctx, other);
      await endorseCeo(ctx, 2);
      await finish(ctx, 2);
      expect(await gov.electedCeo()).to.equal(other.address);
      expect(await gov.ceoStatus(other.address)).to.equal(ELECTED);
      expect(await counted(ctx)).to.equal(0);
      await cast(ctx, 13, 14);
      expect(await counted(ctx)).to.equal(1);
      expect(await gov.electedCeo()).to.equal(other.address);
      await cast(ctx, 0, 1); // an Endorser that voted on the earlier successor votes afresh
      expect(await counted(ctx)).to.equal(2);
    }
  });
});
