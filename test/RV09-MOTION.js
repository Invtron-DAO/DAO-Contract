const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, sellBelowBar, expectError, increaseTime, makeVoters, endorseCeo, timeTo, now } = require("./fixtures");

const ZERO = ethers.constants.AddressZero;
const E18 = ethers.utils.parseUnits("1", 18);

async function newFeed() {
  return (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
}

/// Register, support and seat `w` again (it already holds the INV and the identity record).
async function reseat({ dao, gov, mockFeed }, w) {
  // A seat cannot be taken again while the last seating's support lock runs; the feed is refreshed after the wait.
  const until = (await dao.supportLockedUntil(w.address)).toNumber();
  if (until > (await now())) {
    await timeTo(until);
    await mockFeed.setLatestData(1000n * 10n ** 8n, await now());
    await increaseTime(3601);
  }
  await dao.connect(w).approve(dao.address, E18.mul(10));
  await gov.connect(w).registerEndorserCandidate();
  // The support given for the first seating still stands (and is locked, RV09 H2b), so it is only given once.
  if ((await dao.endorserSupport(w.address)).isZero()) await dao.voteForEndorser(w.address);
  await gov.challengeEndorser(w.address);
  expect(await gov.isEndorser(w.address)).to.equal(true);
}

/// Six Endorsers (bar: 10 INV, holding 11) and a pending feed proposal.
async function setup() {
  const ctx = await deployDaoFixture({ endorserCount: 6 });
  await ctx.dao.proposePriceFeed((await newFeed()).address);
  return ctx;
}

const counts = async (gov) => [
  (await gov.ceoRemovalVotesCounted()).toNumber(),
  (await gov.pendingFeedCancelVotes()).toNumber(),
];

describe("RV09 MOTION: one Endorser vote for E-CEO removal and feed cancel", function () {
  it("the two decisions keep separate votes", async function () {
    const { gov, signers } = await setup();
    await gov.connect(signers[1]).voteToRemoveCeo();
    expect(await counts(gov)).to.deep.equal([1, 0]);
    await gov.connect(signers[1]).cancelPriceFeed();
    await gov.connect(signers[2]).cancelPriceFeed();
    expect(await counts(gov)).to.deep.equal([1, 2]);
    await gov.connect(signers[1]).withdrawCeoRemovalVote();
    expect(await counts(gov)).to.deep.equal([0, 2]);
    await expectError(gov.connect(signers[1]).cancelPriceFeed(), "EndorserAlreadyVoted");
  });

  it("a leaver's votes are void for good, also after it is seated a third time", async function () {
    const ctx = await setup();
    const { gov, signers } = ctx;
    const w = signers[1];
    for (let round = 0; round < 2; round++) {
      await gov.connect(w).voteToRemoveCeo();
      await gov.connect(w).cancelPriceFeed();
      expect(await counts(gov)).to.deep.equal([1, 1]);
      await gov.connect(w).renounceEndorserShip();
      expect(await counts(gov)).to.deep.equal([0, 0]);
      await expectError(gov.connect(w).withdrawCeoRemovalVote(), "NoRemovalVote");
      await reseat(ctx, w);
      expect(await counts(gov)).to.deep.equal([0, 0]);
      expect(await gov.ceoRemovalVoted(0, w.address)).to.equal(false);
      await expectError(gov.connect(w).withdrawCeoRemovalVote(), "NoRemovalVote");
    }
  });

  it("below the bar a vote does not count but is kept, and can still be withdrawn", async function () {
    const { dao, gov, deployer, signers } = await setup();
    const w = signers[1];
    await gov.connect(w).voteToRemoveCeo();
    await gov.connect(w).cancelPriceFeed();
    await sellBelowBar(dao, gov, w, deployer, E18.mul(2));
    expect(await counts(gov)).to.deep.equal([0, 0]);
    await expectError(gov.connect(w).cancelPriceFeed(), "OnlyEndorser");
    await dao.transfer(w.address, E18.mul(2));
    expect(await counts(gov)).to.deep.equal([1, 1]);
    await sellBelowBar(dao, gov, w, deployer, E18.mul(2));
    await gov.connect(w).withdrawCeoRemovalVote();
    await dao.transfer(w.address, E18.mul(2));
    expect(await counts(gov)).to.deep.equal([0, 1]);
  });

  it("a cancel needs a majority only; a removal also needs the minimum count", async function () {
    const { dao, gov, deployer, signers } = await deployDaoFixture({ endorserCount: 3, settings: { ceoRemovalVotes: 3 } });
    await dao.proposePriceFeed((await newFeed()).address);
    await gov.connect(signers[1]).voteToRemoveCeo();
    await gov.connect(signers[2]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(deployer.address); // 2 of 3: a majority, below the minimum
    await gov.connect(signers[1]).cancelPriceFeed();
    await gov.connect(signers[2]).cancelPriceFeed();
    expect(await dao.pendingFeed()).to.equal(ZERO); // 2 of 3 cancels
  });

  it("cancel votes do not carry over to the next proposal", async function () {
    const { dao, gov, signers } = await setup();
    for (let i = 1; i <= 3; i++) await gov.connect(signers[i]).cancelPriceFeed();
    await increaseTime(72 * 3600);
    await dao.proposePriceFeed((await newFeed()).address);
    expect(await counts(gov)).to.deep.equal([0, 0]);
    await gov.connect(signers[1]).cancelPriceFeed(); // votes anew
    expect(await counts(gov)).to.deep.equal([0, 1]);
  });

  it("removal votes do not carry over to the next term", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 6 });
    const { dao, gov, signers, verify } = ctx;
    await gov.connect(signers[1]).voteToRemoveCeo();
    await gov.connect(signers[2]).voteToRemoveCeo();
    const [c, v] = await makeVoters(ctx, 2, "100", "motion");
    await verify(c.address);
    await dao.connect(c).approve(dao.address, E18);
    await gov.connect(c).applyForCeo();
    await endorseCeo(ctx, 1);
    await gov.connect(v).voteOnCeoByUser(1, true, v.address);
    await increaseTime(72 * 3600);
    await gov.finalizeCeoVote(1);
    await increaseTime(360 * 3600);
    await gov.activateElectedCeo();
    expect((await gov.ceoTerm()).toNumber()).to.equal(1);
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(0);
    await gov.connect(signers[1]).voteToRemoveCeo(); // votes anew
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    expect(await gov.ceoRemovalVoted(0, signers[1].address)).to.equal(true);
    expect(await gov.ceoRemovalVoted(1, signers[2].address)).to.equal(false);
  });
});
