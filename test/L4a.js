const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  openFundingRequest,
  makeVoters,
  castVote,
  toAfterVoting,
  expectError,
  increaseTime,
  timeTo,
  now,
} = require("./fixtures");

// The smallest conversions used here: at $1,000 / INV a smaller amount mints no INV and is refused.
const DUST = 1000;
const refreshFeed = async (feed) => feed.pushRound(1000n * 10n ** 8n, (await now()) - 3600);

async function setupExecuted() {
  const ctx = await deployDaoFixture();
  const { fundingMgr } = ctx;
  const id = await openFundingRequest(ctx, { softCapAmount: 10e6, hardCapAmount: 10e6 });
  const voters = await makeVoters(ctx, 10);
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  await refreshFeed(ctx.mockFeed);
  return { ctx, id };
}

describe("L-4a: sliding conversion window and non-transferable INV-USD", function () {
  it("limits conversions in a sliding 24h window, with no boundary gap", async function () {
    const { ctx, id } = await setupExecuted();
    const { dao, mockFeed } = ctx;
    const limit = (await dao.getExchangeState(id)).limit;
    // The window is counted in clock-hour slots, so start 10 minutes into an hour: every conversion below then falls
    // in the same slot on every run.
    await timeTo(Math.ceil((await now()) / 3600) * 3600 + 600);
    await refreshFeed(mockFeed);
    // Attack on a fixed window: tiny conversion opens the window, rest just before 24h, full limit at 24h.
    await dao.exchangeInvUsdForInv(id, DUST);
    const start = (await dao.getExchangeState(id)).lastDay;
    await increaseTime(23 * 3600 + 59 * 60);
    await refreshFeed(mockFeed);
    await dao.exchangeInvUsdForInv(id, limit.sub(DUST));
    expect((await dao.getExchangeState(id)).exchanged.toString()).to.equal(limit.toString());
    await increaseTime(2 * 60); // now 24h+ after the first conversion
    await refreshFeed(mockFeed);
    await expectError(dao.exchangeInvUsdForInv(id, 1), "ExceedsDailyLimit");
    // Even a third of the limit stays blocked while the big conversion is inside the window
    await increaseTime(3600);
    await refreshFeed(mockFeed);
    await expectError(dao.exchangeInvUsdForInv(id, limit.div(3)), "ExceedsDailyLimit");
    // After the big conversion leaves the window (at most 25h later), the full limit is free again
    await increaseTime(25 * 3600);
    await refreshFeed(mockFeed);
    expect((await dao.getExchangeState(id)).exchanged.toString()).to.equal("0");
    await dao.exchangeInvUsdForInv(id, limit);
    expect((await dao.getExchangeState(id)).lastDay.gt(start)).to.equal(true);
  });

  it("INV-USD cannot be transferred to anyone, including the DAO", async function () {
    const { ctx, id } = await setupExecuted();
    const { dao, invUsd, deployer, signers } = ctx;
    const bal = await invUsd.balanceOf(deployer.address);
    expect(bal.gt(0)).to.equal(true);
    await expectError(invUsd.transfer(dao.address, 1), "InvalidExchangeRecipient");
    await expectError(invUsd.transfer(signers[7].address, 1), "InvalidExchangeRecipient");
    await invUsd.approve(signers[7].address, 1);
    await expectError(invUsd.connect(signers[7]).transferFrom(deployer.address, dao.address, 1), "InvalidExchangeRecipient");
    // conversion (burn) still works
    await dao.exchangeInvUsdForInv(id, DUST);
  });
});
