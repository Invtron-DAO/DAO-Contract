const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const E = (x) => ethers.utils.parseUnits(x, 18);
const DAY = 86400;

/// A registered, funded and backed candidate on a board with an empty seat; nothing has moved the reference price
/// since deployment ($1,000).
async function ready() {
  const ctx = await f.deployDaoFixture();
  const { dao, gov } = ctx;
  const [x] = await f.makeVoters(ctx, 1, "11", "seatage-candidate");
  const [backer] = await f.makeVoters(ctx, 1, "10", "seatage-backer");
  await ctx.verify(x.address);
  await dao.connect(x).approve(dao.address, E("1"));
  await gov.connect(x).registerEndorserCandidate();
  await dao.connect(backer).voteForEndorser(x.address);
  return { ...ctx, x, since: (await dao.lastPriceAt()).toNumber() };
}

describe("RV09 SEATAGE: the age of the fallback price of a seat", function () {
  it("refuses a seat when the feed is dead and the last accepted price is older than 7 days (END-6)", async function () {
    const ctx = await ready();
    const { gov, mockFeed, x } = ctx;
    // The market falls to $10, then the feed stops.
    await mockFeed.setLatestData(10n * 10n ** 8n, (await f.now()) + 1);
    await f.timeTo(ctx.since + 7 * DAY);
    await ethers.provider.send("evm_setNextBlockTimestamp", [ctx.since + 7 * DAY + 1]);
    await f.expectError(gov.challengeEndorser(x.address), "SeatPriceTooOld");
    expect(await gov.isEndorser(x.address)).to.equal(false);
  });

  it("seats at the fallback price while it is at most 7 days old", async function () {
    const ctx = await ready();
    const { gov, x } = ctx;
    expect((await gov.SEAT_PRICE_MAX_AGE()).toNumber()).to.equal(7 * DAY);
    await f.timeTo(ctx.since + 7 * DAY - 10);
    await f.expectError(ctx.dao.getLatestUsdPrice(), "OracleStale");
    await ethers.provider.send("evm_setNextBlockTimestamp", [ctx.since + 7 * DAY]);
    await gov.challengeEndorser(x.address);
    expect((await gov.endorserBarInv(x.address)).toString()).to.equal(E("10").toString());
  });

  it("does not look at the reference's age while the feed can be read", async function () {
    const ctx = await ready();
    const { gov, mockFeed, x } = ctx;
    await f.increaseTime(30 * DAY);
    await mockFeed.pushRound(2000n * 10n ** 8n, (await f.now()) - 3600);
    await gov.challengeEndorser(x.address);
    expect((await gov.endorserBarInv(x.address)).toString()).to.equal(E("5").toString());
  });
});
