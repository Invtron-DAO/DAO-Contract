const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, increaseTime, makeCommitment, now, expectError, eventsOf, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const H = 3600;
const FREEZE = "CeoHandoverFreeze";
const ZERO = ethers.constants.AddressZero;

async function newFeed() {
  return (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
}

/// A candidate applies, wins both votes and is finalised; the handover then runs for `wait` hours.
async function elect(ctx, cand, exp) {
  const { dao, gov, whitelist, deployer, signers } = ctx;
  await whitelist.connect(deployer).recordVerification(cand.address, 7, exp, makeCommitment(cand.address));
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
  await gov.connect(cand).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  await endorseCeo(ctx, id);
  await gov.connect(deployer).voteOnCeoByUser(id, true, deployer.address);
  await increaseTime(72 * H + 1);
  await gov.finalizeCeoVote(id);
}

describe("O-7: activating an elected E-CEO clears the pending feed proposal", function () {
  it("clears the outgoing E-CEO's proposal and lets the new E-CEO propose at once", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const a = signers[1];
    const f1 = await newFeed();
    await dao.proposePriceFeed(f1.address);
    expect((await dao.nextFeedProposalAt()).toNumber()).to.be.greaterThan(await now());
    await elect(ctx, a, (await now()) + 365 * 24 * H);
    // handover freeze: nobody proposes while a successor is elected
    await expectError(dao.proposePriceFeed(f1.address), FREEZE);
    expect(await dao.pendingFeed()).to.equal(f1.address);
    await increaseTime(360 * H + 1);
    const rc = await (await gov.activateElectedCeo()).wait();
    const [ev] = eventsOf(dao, rc, "PriceFeedProposalCancelled");
    expect(ev.args.feed).to.equal(f1.address);
    expect(await gov.currentCeo()).to.equal(a.address);
    expect(await dao.pendingFeed()).to.equal(ZERO);
    expect((await dao.nextFeedProposalAt()).toNumber()).to.equal(0);
    // the new E-CEO proposes at once, no cooldown
    const f2 = await newFeed();
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
    await dao.connect(a).proposePriceFeed(f2.address);
    expect(await dao.pendingFeed()).to.equal(f2.address);
  });

  it("activation without a pending proposal emits no cancellation", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    await elect(ctx, signers[1], (await now()) + 365 * 24 * H);
    await increaseTime(360 * H + 1);
    const rc = await (await gov.activateElectedCeo()).wait();
    expect(eventsOf(dao, rc, "PriceFeedProposalCancelled")).to.be.empty;
  });

  it("a voided election leaves the sitting E-CEO's proposal and cooldown", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, deployer, signers } = ctx;
    const f1 = await newFeed();
    await dao.proposePriceFeed(f1.address);
    const next = await dao.nextFeedProposalAt();
    await elect(ctx, signers[1], (await now()) + 534 * H);
    await increaseTime(500 * H);
    const rc = await (await gov.activateElectedCeo()).wait();
    expect(rc.events.map((e) => e.event)).to.include("ElectedCeoVoided");
    expect(await gov.currentCeo()).to.equal(deployer.address);
    expect(await dao.pendingFeed()).to.equal(f1.address);
    expect(eventsOf(dao, rc, "PriceFeedProposalCancelled")).to.be.empty;
    expect((await dao.nextFeedProposalAt()).toString()).to.equal(next.toString());
  });
});
