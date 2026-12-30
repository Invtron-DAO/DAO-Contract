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
  now,
  expectError,
} = require("./fixtures");

const P = (usd) => BigInt(usd) * 10n ** 8n;

async function setupExecuted(opts) {
  const ctx = await deployDaoFixture(opts);
  const { fundingMgr } = ctx;
  const id = await openFundingRequest(ctx, { softCapAmount: 10e6, hardCapAmount: 10e6 });
  const voters = await makeVoters(ctx, 10);
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  return { ctx, id };
}

describe("M-12: oracle hardening", function () {
  const amt = ethers.utils.parseUnits("0.1", 18);

  it("a zero-amount conversion reverts", async function () {
    const { ctx, id } = await setupExecuted();
    await expectError(ctx.dao.exchangeInvUsdForInv(id, 0), "ZeroAmount");
  });

  it("conversion needs 30 minutes of TWAP coverage; voting does not", async function () {
    const { ctx, id } = await setupExecuted();
    const { dao, mockFeed } = ctx;
    // Phase boundary: only a round that is 10 minutes old is visible, so coverage is 600 s.
    const T = (await now()) + 10000;
    await mockFeed.setPhase(2);
    await mockFeed.pushRound(P(1000), T - 600);
    await ethers.provider.send("evm_setNextBlockTimestamp", [T]);
    await expectError(dao.exchangeInvUsdForInv(id, amt), "TwapCoverageTooLow");
    // The price itself is still readable (votes and fees use it)
    expect((await dao.getLatestUsdPrice()).toBigInt()).to.equal(P(1000) * 10n ** 10n);

    // 40 minutes of coverage converts
    await mockFeed.pushRound(P(1000), T + 100 - 2400);
    await ethers.provider.send("evm_setNextBlockTimestamp", [T + 100]);
    await dao.exchangeInvUsdForInv(id, amt);
  });

  it("a price older than maxPriceAge reverts; a longer setting accepts it", async function () {
    const short = await setupExecuted({ settings: { maxPriceAge: 3600 } });
    const T = (await now()) + 10000;
    await short.ctx.mockFeed.pushRound(P(1000), T - 7200);
    await ethers.provider.send("evm_setNextBlockTimestamp", [T]);
    await expectError(short.ctx.dao.exchangeInvUsdForInv(short.id, amt), "OracleStale");
    expect((await short.ctx.dao.maxPriceAge()).toNumber()).to.equal(3600);

    const long = await setupExecuted();
    const T2 = (await now()) + 10000;
    await long.ctx.mockFeed.pushRound(P(1000), T2 - 7200);
    await ethers.provider.send("evm_setNextBlockTimestamp", [T2]);
    await long.ctx.dao.exchangeInvUsdForInv(long.id, amt);
  });

  it("the constructor rejects a zero maxPriceAge", async function () {
    await expectError(deployDaoFixture({ settings: { maxPriceAge: 0 } }), "InvalidSettings");
  });
});
