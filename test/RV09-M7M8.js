const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const E8 = 10n ** 8n;
const E18 = 10n ** 18n;
const DAY = 86400;

/// A dollar price as a feed answer (8 decimals) and as a DAO price (18 decimals).
const feed = (usd) => BigInt(usd) * E8;
const usd18 = (usd) => (BigInt(usd) * E18).toString();

/// An executed request of the deployer, so it holds INV-USD to convert. The reference price is $1,000.
async function executedFixture(settings) {
  const ctx = await f.deployDaoFixture({ settings });
  const { fundingMgr } = ctx;
  const id = await f.openFundingRequest(ctx);
  for (const v of await f.makeVoters(ctx, 11, "1000000")) await f.castVote(fundingMgr, v, id, v.address, true);
  await f.toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  const { limit } = await ctx.dao.getExchangeState(id);
  // The deployment's reference is days old by now: one conversion at $1,000 makes it fresh.
  await settle(ctx.mockFeed, 1000);
  await ctx.dao.exchangeInvUsdForInv(id, DUST);
  return { ...ctx, id, limit };
}

/// Put the feed at `price` dollars for long enough that the whole TWAP window shows it.
async function settle(mockFeed, price) {
  await mockFeed.pushRound(feed(price), (await f.now()) - 3600);
}

async function reference(dao) {
  return { price: (await dao.lastPrice()).toString(), at: (await dao.lastPriceAt()).toNumber() };
}

/// Smallest INV-USD that mints 1 wei of INV at up to $1,000.
const DUST = 1000;

describe("RV09 M7/M8: the conversion guard's reference", function () {
  it("refuses a conversion that mints no INV", async function () {
    const { dao, id } = await executedFixture();
    await f.expectError(dao.exchangeInvUsdForInv(id, 1), "ZeroAmount");
    await f.expectError(dao.exchangeInvUsdForInv(id, DUST - 1), "ZeroAmount");
    await dao.exchangeInvUsdForInv(id, DUST);
  });

  it("cannot be walked down within an hour by dust conversions (GAP-1)", async function () {
    const { dao, mockFeed, id, limit } = await executedFixture();
    const before = await reference(dao);

    await mockFeed.pushRound(feed(100), await f.now()); // the TWAP slides from $1,000 to $100 over the next hour
    const t0 = await f.now();
    let accepted = 0;
    let refused = false;
    while ((await f.now()) - t0 < 3600) {
      await f.increaseTime(30);
      try {
        await dao.exchangeInvUsdForInv(id, DUST * 10);
        accepted++;
      } catch (e) {
        expect(e.message).to.include("PriceOutOfBounds");
        refused = true;
        break;
      }
    }
    expect(refused).to.equal(true);
    expect(accepted).to.be.lessThan(20); // only while the TWAP was still within 10% of $1,000
    expect(await reference(dao)).to.deep.equal(before);
    await f.increaseTime(3600);
    await f.expectError(dao.exchangeInvUsdForInv(id, limit.div(2)), "PriceOutOfBounds");
  });

  it("moves the reference at most once per 24 hours", async function () {
    const { dao, mockFeed, id } = await executedFixture();
    await f.increaseTime(DAY);
    await settle(mockFeed, 1050);
    await dao.exchangeInvUsdForInv(id, DUST * 2);
    const first = await reference(dao);
    expect(first.price).to.equal(usd18(1050));
    expect(first.at).to.equal(await f.now());

    for (const [wait, price] of [[3600, 1100], [12 * 3600, 1000], [DAY - 13 * 3600 - 60, 1080]]) {
      await f.increaseTime(wait);
      await settle(mockFeed, price);
      await dao.exchangeInvUsdForInv(id, DUST * 2); // converts, at the current price
      expect(await reference(dao)).to.deep.equal(first);
    }

    await f.timeTo(first.at + DAY - 1);
    await settle(mockFeed, 1100); // pushRound is mined at first.at + DAY
    await dao.exchangeInvUsdForInv(id, DUST * 2);
    const second = await reference(dao);
    expect(second.price).to.equal(usd18(1100));
    expect(second.at - first.at).to.be.greaterThanOrEqual(DAY);
  });

  for (const [name, price, early] of [["fall", 500, 3 * DAY], ["rise", 1500, 3 * DAY]]) {
    it(`converts a real 50% ${name} after 4 days without any conversion in between`, async function () {
      const { dao, mockFeed, id, limit } = await executedFixture();
      const { at } = await reference(dao);
      await f.timeTo(at + early);
      await settle(mockFeed, price);
      await f.expectError(dao.exchangeInvUsdForInv(id, limit), "PriceOutOfBounds");
      await f.timeTo(at + 4 * DAY);
      await settle(mockFeed, price);
      await dao.exchangeInvUsdForInv(id, limit);
      expect((await reference(dao)).price).to.equal(usd18(price));
    });
  }

  for (const [name, price] of [["fall", 750], ["rise", 1250]]) {
    it(`a ${name} of 25% cannot use a fresh reference until it has widened`, async function () {
      const { dao, mockFeed, id } = await executedFixture();
      await f.increaseTime(3600);
      await settle(mockFeed, price);
      await f.expectError(dao.exchangeInvUsdForInv(id, DUST * 2), "PriceOutOfBounds");
      await f.increaseTime(DAY); // 25 hours old: 20.4% allowed
      await settle(mockFeed, price);
      await f.expectError(dao.exchangeInvUsdForInv(id, DUST * 2), "PriceOutOfBounds");
    });
  }

  it("refuses a price below MIN_VALID_PRICE even after 9 quiet days (ORA-3)", async function () {
    const { dao, mockFeed, id, limit } = await executedFixture({ minValidPrice: 10n ** 16n }); // $0.01
    await f.increaseTime(9 * DAY);
    await mockFeed.pushRound(999999n, (await f.now()) - 3600); // just under $0.01
    await f.expectError(dao.exchangeInvUsdForInv(id, limit), "PriceBelowMinimum");
    await mockFeed.pushRound(1000000n, (await f.now()) - 3600); // exactly the minimum
    await dao.exchangeInvUsdForInv(id, limit);
  });
});
