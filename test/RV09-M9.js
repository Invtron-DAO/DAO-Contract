const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const E8 = 10n ** 8n;
const H = 3600;
const DAY = 86400;
const ZERO = ethers.constants.AddressZero;

async function newFeed(usd) {
  const F = await ethers.getContractFactory("MockV3Aggregator");
  return F.deploy(8, BigInt(usd) * E8);
}

/// Put `answer` on each feed for long enough that the whole TWAP window shows it.
async function settle(feeds) {
  const t = await f.now();
  for (const [feed, answer] of feeds) await feed.pushRound(answer, t - H);
}

const usd = (n) => BigInt(n) * E8;
const event = (rc, name) => rc.events.find((e) => e.event === name);
const activate = async (dao) => (await dao.activatePriceFeed()).wait();

/// A pending proposal of a $1,000 feed (normal) or a $1,200 feed (emergency).
async function proposed(price = 1000) {
  const ctx = await f.deployDaoFixture();
  const next = await newFeed(price);
  await ctx.dao.proposePriceFeed(next.address);
  const at = (await ctx.dao.pendingFeedProposedAt()).toNumber();
  return { ...ctx, next, price, at };
}

/// Jump to `ts` with both feeds fresh, so that the next transaction is mined exactly at `ts`.
async function jumpTo(ctx, ts, nextPrice = ctx.price) {
  await f.timeTo(ts - 10);
  await settle([[ctx.mockFeed, usd(1000)], [ctx.next, usd(nextPrice)]]);
  await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
}

async function expectCleared(dao, mockFeed, rc, name, priceBefore) {
  expect(event(rc, name), name).to.not.equal(undefined);
  expect(event(rc, "PriceFeedActivated")).to.equal(undefined);
  expect(await dao.pendingFeed()).to.equal(ZERO);
  expect((await dao.pendingFeedActivationDeadline()).toNumber()).to.equal(0);
  expect((await dao.lastPrice()).toString()).to.equal(priceBefore.toString());
}

describe("RV09 M9: a feed proposal lapses", function () {
  it("cannot be activated 90 days later at a price of 1e-8 (ORA-2)", async function () {
    const ctx = await proposed();
    const { dao, mockFeed, next, signers } = ctx;
    const priceBefore = await dao.lastPrice();
    const cooldown = await dao.nextFeedProposalAt();
    await f.increaseTime(90 * DAY);
    await settle([[mockFeed, usd(1000)], [next, 1n]]);
    const rc = await (await dao.connect(signers[5]).activatePriceFeed()).wait();
    await expectCleared(dao, mockFeed, rc, "PriceFeedProposalLapsed", priceBefore);
    expect((await dao.nextFeedProposalAt()).toString()).to.equal(cooldown.toString());
    await f.expectError(dao.activatePriceFeed(), "NoPendingFeed");
  });

  it("shows the latest activation time", async function () {
    const normal = await proposed(1000);
    expect((await normal.dao.FEED_ACTIVATION_WINDOW()).toNumber()).to.equal(7 * DAY);
    expect((await normal.dao.pendingFeedActivationDeadline()).toNumber()).to.equal(normal.at + 72 * H + 7 * DAY);
    const emergency = await proposed(1200);
    expect((await emergency.dao.pendingFeedActivationDeadline()).toNumber()).to.equal(emergency.at + 14 * DAY);
  });

  for (const [kind, price, delay] of [["normal", 1000, 72 * H], ["emergency", 1200, 7 * DAY]]) {
    it(`activates the ${kind} proposal in the last second of its window, not after it`, async function () {
      const inside = await proposed(price);
      await jumpTo(inside, inside.at + delay + 7 * DAY);
      expect(event(await activate(inside.dao), "PriceFeedActivated")).to.not.equal(undefined);
      expect((await inside.dao.lastPrice()).toBigInt()).to.equal(usd(price) * 10n ** 10n);

      const late = await proposed(price);
      const priceBefore = await late.dao.lastPrice();
      await jumpTo(late, late.at + delay + 7 * DAY + 1);
      await expectCleared(late.dao, late.mockFeed, await activate(late.dao), "PriceFeedProposalLapsed", priceBefore);
    });
  }

  it("clears a lapsed proposal even when its feed can no longer be read", async function () {
    const ctx = await proposed();
    const priceBefore = await ctx.dao.lastPrice();
    await f.increaseTime(30 * DAY); // both feeds are stale
    await expectCleared(ctx.dao, ctx.mockFeed, await activate(ctx.dao), "PriceFeedProposalLapsed", priceBefore);
  });

  it("drops a normal proposal whose feed moved more than 10%, and the E-CEO need not wait longer", async function () {
    const ctx = await proposed();
    const { dao, mockFeed, next } = ctx;
    const priceBefore = await dao.lastPrice();
    const cooldown = await dao.nextFeedProposalAt();
    await jumpTo(ctx, ctx.at + 72 * H + 10, 1101);
    await expectCleared(dao, mockFeed, await activate(dao), "PriceFeedProposalDropped", priceBefore);
    expect((await dao.nextFeedProposalAt()).toString()).to.equal(cooldown.toString());
    await dao.proposePriceFeed(next.address); // at once, now classified emergency
    expect(await dao.pendingFeedEmergency()).to.equal(true);
  });

  it("drops a normal proposal when the old feed has died", async function () {
    const ctx = await proposed();
    const priceBefore = await ctx.dao.lastPrice();
    await f.increaseTime(72 * H + 10);
    await settle([[ctx.next, usd(1000)]]);
    await expectCleared(ctx.dao, ctx.mockFeed, await activate(ctx.dao), "PriceFeedProposalDropped", priceBefore);
  });

  it("lets the E-CEO propose again after a lapse", async function () {
    const ctx = await proposed();
    const { dao, mockFeed, next } = ctx;
    await f.increaseTime(11 * DAY);
    await settle([[mockFeed, usd(1000)], [next, usd(1000)]]);
    await activate(dao);
    await dao.proposePriceFeed(next.address);
    await f.increaseTime(72 * H + 10);
    await settle([[mockFeed, usd(1000)], [next, usd(1000)]]);
    expect(event(await activate(dao), "PriceFeedActivated")).to.not.equal(undefined);
  });

  it("an Endorser majority on a lapsed proposal only clears it, with no new wait", async function () {
    const ctx = await proposed();
    const { dao, gov, signers, extraEndorsers } = ctx;
    const all = signers.concat(extraEndorsers);
    for (let i = 0; i < 13; i++) await gov.connect(all[i]).cancelPriceFeed();
    const cooldown = await dao.nextFeedProposalAt();
    await f.increaseTime(11 * DAY);
    const rc = await (await gov.connect(all[13]).cancelPriceFeed()).wait();
    expect(f.eventsOf(dao, rc, "PriceFeedProposalLapsed").length).to.equal(1);
    expect(f.eventsOf(dao, rc, "PriceFeedProposalCancelled").length).to.equal(0);
    expect(await dao.pendingFeed()).to.equal(ZERO);
    expect((await dao.nextFeedProposalAt()).toString()).to.equal(cooldown.toString());
  });
});
