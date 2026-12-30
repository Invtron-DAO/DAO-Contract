const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const E = (x) => ethers.utils.parseUnits(x, 18);
const E8 = 10n ** 8n;
const H = 3600;
const DAY = 86400;
const ZERO = ethers.constants.AddressZero;

/// The mainnet removal rule: 14 of the 26 initial Endorsers remove the E-CEO.
async function removeCeo({ gov, signers }) {
  for (let i = 1; i <= 14; i++) await gov.connect(signers[i]).voteToRemoveCeo();
  expect(await gov.currentCeo()).to.equal(ZERO);
}

/// A verified wallet with `inv` INV that has approved the DAO for the application fee.
async function candidate(ctx, inv = "1000") {
  const [w] = await f.makeVoters(ctx, 1, inv, "m10-candidate");
  // Recorded while there is an E-CEO to do it, and long enough to outlast the outage.
  await ctx.verify(w.address);
  await ctx.dao.connect(w).approve(ctx.dao.address, E("10"));
  return w;
}

/// A candidate, then an empty seat and a feed that stops for good (ORA-1).
async function frozen(inv) {
  const ctx = await f.deployDaoFixture({ settings: { ceoRemovalVotes: 10 } });
  const alice = await candidate(ctx, inv);
  await removeCeo(ctx);
  await f.increaseTime(2 * DAY);
  await f.expectError(ctx.dao.getLatestUsdPrice(), "OracleStale");
  return { ...ctx, alice };
}

describe("RV09 M10a: an E-CEO application with a dead feed", function () {
  it("is accepted at the last accepted price, however old, and can be elected (ORA-1)", async function () {
    const ctx = await frozen();
    const { dao, gov, alice } = ctx;
    await f.increaseTime(300 * DAY);
    const before = await dao.balanceOf(alice.address);
    await gov.connect(alice).applyForCeo();
    // $1,000 is the last accepted price: a $25,000 holding and a $100 fee.
    expect((await gov.ceoHoldingInv(alice.address)).toString()).to.equal(E("25").toString());
    expect(before.sub(await dao.balanceOf(alice.address)).toString()).to.equal(E("0.1").toString());

    await f.endorseCeo(ctx, 1);
    const [voter] = await f.makeVoters(ctx, 1, "5", "m10-voter");
    await gov.connect(voter).voteOnCeoByUser(1, true, voter.address);
    await f.increaseTime(4 * DAY);
    await gov.finalizeCeoVote(1);
    await f.increaseTime(15 * DAY);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(alice.address);
    // The new E-CEO replaces the dead feed (emergency path).
    const F = await ethers.getContractFactory("MockV3Aggregator");
    const next = await F.deploy(8, 1000n * E8);
    await dao.connect(alice).proposePriceFeed(next.address);
    expect(await dao.pendingFeedEmergency()).to.equal(true);
  });

  it("still needs the holding at that price", async function () {
    const { gov, alice } = await frozen("24");
    await f.expectError(gov.connect(alice).applyForCeo(), "InsufficientInvBalance");
  });

  it("still refuses a last accepted price below MIN_VALID_PRICE", async function () {
    // A feed activation can set a reference below the minimum.
    const ctx = await f.deployDaoFixture({ settings: { minValidPrice: 500n * 10n ** 18n } });
    const { dao, gov } = ctx;
    const F = await ethers.getContractFactory("MockV3Aggregator");
    const low = await F.deploy(8, 100n * E8);
    await dao.proposePriceFeed(low.address);
    await f.increaseTime(7 * DAY);
    await low.pushRound(100n * E8, (await f.now()) - H);
    await dao.activatePriceFeed();
    await f.increaseTime(2 * DAY);
    const alice = await candidate(ctx);
    await f.expectError(gov.connect(alice).applyForCeo(), "PriceBelowMinimum");
  });

  it("uses the live price while the feed can be read", async function () {
    const ctx = await f.deployDaoFixture();
    const { gov, mockFeed } = ctx;
    await mockFeed.pushRound(2000n * E8, (await f.now()) - H);
    const alice = await candidate(ctx);
    await gov.connect(alice).applyForCeo();
    expect((await gov.ceoHoldingInv(alice.address)).toString()).to.equal(E("12.5").toString());
  });
});

async function newFeed(price = 1000n) {
  const F = await ethers.getContractFactory("MockV3Aggregator");
  return F.deploy(8, price * E8);
}

/// `n` Endorsers, from the last initial one down, vote to propose `feed` (none of them is used to remove the E-CEO).
async function voteFeed({ gov, signers, extraEndorsers }, feed, n, skip = 0) {
  const all = signers.concat(extraEndorsers).slice(0, 26).reverse();
  for (const e of all.slice(skip, skip + n)) await gov.connect(e).voteToProposeFeed(feed.address);
}

const keepFresh = async (feed) => feed.pushRound(1000n * E8, (await f.now()) - H);
const fixture = () => f.deployDaoFixture({ settings: { ceoRemovalVotes: 10 } });

describe("RV09 M10b: the Endorsers propose a feed", function () {
  it("recovers an empty seat and a dead feed after 7 days (ORA-1)", async function () {
    const ctx = await frozen();
    const { dao, gov, signers, alice } = ctx;
    const next = await newFeed(200n);
    // All 26 Endorsers hold their bar, so 14 are a majority.
    await voteFeed(ctx, next, 13);
    expect(await dao.pendingFeed()).to.equal(ZERO);
    expect((await gov.feedProposalVotesCounted(next.address)).toNumber()).to.equal(13);
    await voteFeed(ctx, next, 1, 13);
    expect(await dao.pendingFeed()).to.equal(next.address);
    expect(await dao.pendingFeedEmergency()).to.equal(true);
    expect(await dao.pendingFeedByEndorsers()).to.equal(true);
    expect((await gov.feedProposalVotesCounted(next.address)).toNumber()).to.equal(0);

    await f.increaseTime(7 * DAY - 60);
    await f.expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
    await f.increaseTime(60);
    await next.pushRound(200n * E8, (await f.now()) - H);
    await dao.connect(signers[3]).activatePriceFeed();
    expect((await dao.getLatestUsdPrice()).toString()).to.equal(E("200").toString());
    expect(await dao.pendingFeedByEndorsers()).to.equal(false);
    await gov.connect(alice).applyForCeo();
    expect((await gov.ceoHoldingInv(alice.address)).toString()).to.equal(E("125").toString());
  });

  it("reverts with a live feed and a sitting E-CEO", async function () {
    const ctx = await fixture();
    const next = await newFeed();
    await f.expectError(ctx.gov.connect(ctx.signers[1]).voteToProposeFeed(next.address), "FeedRecoveryNotAllowed");
  });

  it("works with a sitting E-CEO while the feed is dead, and not once it is back", async function () {
    const ctx = await fixture();
    const { dao, mockFeed } = ctx;
    const next = await newFeed();
    await f.increaseTime(2 * DAY);
    await keepFresh(next);
    await voteFeed(ctx, next, 13);
    await keepFresh(mockFeed);
    await f.expectError(voteFeed(ctx, next, 1, 13), "FeedRecoveryNotAllowed");
    expect(await dao.pendingFeed()).to.equal(ZERO);
  });

  it("works with a live feed while the seat is empty", async function () {
    const ctx = await fixture();
    await removeCeo(ctx);
    const next = await newFeed();
    await voteFeed(ctx, next, 14);
    expect(await ctx.dao.pendingFeed()).to.equal(next.address);
    expect(await ctx.dao.pendingFeedEmergency()).to.equal(true);
  });

  it("needs ceoRemovalVotes as well as a majority, and only Endorsers vote", async function () {
    const ctx = await f.deployDaoFixture({ settings: { ceoRemovalVotes: 10 }, endorserCount: 12 });
    const { gov, dao, signers } = ctx;
    for (let i = 1; i <= 10; i++) await gov.connect(signers[i]).voteToRemoveCeo();
    const next = await newFeed();
    await f.expectError(gov.connect(signers[15]).voteToProposeFeed(next.address), "OnlyEndorser");
    for (let i = 0; i < 9; i++) await gov.connect(signers[i]).voteToProposeFeed(next.address);
    expect(await dao.pendingFeed()).to.equal(ZERO);
    await gov.connect(signers[9]).voteToProposeFeed(next.address);
    expect(await dao.pendingFeed()).to.equal(next.address);
  });

  it("validates the new feed like proposePriceFeed", async function () {
    const ctx = await fixture();
    const { gov, signers } = ctx;
    await removeCeo(ctx);
    const stale = await newFeed();
    await f.increaseTime(2 * DAY);
    await voteFeed(ctx, stale, 13);
    await f.expectError(voteFeed(ctx, stale, 1, 13), "OracleStale");
    const none = { address: ZERO };
    await voteFeed(ctx, none, 13);
    await f.expectError(voteFeed(ctx, none, 1, 13), "InvalidFeedAddress");
    expect(await gov.feedProposalVoted(ZERO, signers[13].address)).to.equal(true);
  });

  it("waits while another proposal is stored", async function () {
    const ctx = await fixture();
    const { dao, gov, signers } = ctx;
    const first = await newFeed();
    await dao.proposePriceFeed(first.address);
    await removeCeo(ctx); // the E-CEO's own proposal ends with its removal
    await voteFeed(ctx, first, 14);
    const second = await newFeed();
    await f.expectError(gov.connect(signers[1]).voteToProposeFeed(second.address), "FeedProposalPending");

    // A lapsed one is cleared by activatePriceFeed, then a new motion can pass.
    await f.increaseTime(15 * DAY);
    await dao.activatePriceFeed();
    await keepFresh(second);
    await voteFeed(ctx, second, 14);
    expect(await dao.pendingFeed()).to.equal(second.address);
  });

  it("can be cancelled by the Endorsers, and old votes do not carry to a later proposal of the same feed", async function () {
    const ctx = await fixture();
    const { dao, gov, signers } = ctx;
    await removeCeo(ctx);
    const next = await newFeed();
    await voteFeed(ctx, next, 14);
    for (let i = 0; i < 14; i++) await gov.connect(signers[i]).cancelPriceFeed();
    expect(await dao.pendingFeed()).to.equal(ZERO);
    expect(await dao.pendingFeedByEndorsers()).to.equal(false);
    expect((await gov.feedProposalVotesCounted(next.address)).toNumber()).to.equal(0);
    await voteFeed(ctx, next, 1);
    expect((await gov.feedProposalVotesCounted(next.address)).toNumber()).to.equal(1);
    expect(await dao.pendingFeed()).to.equal(ZERO);
  });

  it("cannot be replaced by the E-CEO or dropped by the end of a term", async function () {
    const ctx = await fixture();
    const { dao, deployer } = ctx;
    const next = await newFeed();
    const own = await newFeed();
    await f.increaseTime(2 * DAY);
    await keepFresh(next);
    await keepFresh(own);
    await voteFeed(ctx, next, 14);
    await f.expectError(dao.connect(deployer).proposePriceFeed(own.address), "FeedProposalPending");
    await removeCeo(ctx);
    expect(await dao.pendingFeed()).to.equal(next.address);
  });

  it("stays pending when a successor takes office", async function () {
    const ctx = await fixture();
    const { dao, gov, mockFeed } = ctx;
    const alice = await candidate(ctx);
    await gov.connect(alice).applyForCeo();
    await f.endorseCeo(ctx, 1);
    const [voter] = await f.makeVoters(ctx, 1, "5", "m10-voter");
    await gov.connect(voter).voteOnCeoByUser(1, true, voter.address);
    await f.increaseTime(4 * DAY);
    await gov.finalizeCeoVote(1);
    await f.increaseTime(12 * DAY);
    await removeCeo(ctx);
    const next = await newFeed();
    await keepFresh(next);
    await voteFeed(ctx, next, 14);
    await f.increaseTime(3 * DAY);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(alice.address);
    expect(await dao.pendingFeed()).to.equal(next.address);
    await f.increaseTime(4 * DAY);
    await keepFresh(next);
    await keepFresh(mockFeed);
    await dao.activatePriceFeed();
    expect(await dao.pendingFeed()).to.equal(ZERO);
  });

  it("can be replaced by the E-CEO once it has lapsed", async function () {
    const ctx = await fixture();
    const { dao } = ctx;
    const next = await newFeed();
    await f.increaseTime(2 * DAY);
    await keepFresh(next);
    await voteFeed(ctx, next, 14);
    await f.increaseTime(15 * DAY);
    const own = await newFeed();
    await dao.proposePriceFeed(own.address);
    expect(await dao.pendingFeed()).to.equal(own.address);
    expect(await dao.pendingFeedByEndorsers()).to.equal(false);
  });

  it("can only reach the DAO through the GovernanceManager", async function () {
    const ctx = await fixture();
    await f.expectError(ctx.dao.proposeFeedByEndorsers(ctx.mockFeed.address), "OnlyGovernance");
  });
});
