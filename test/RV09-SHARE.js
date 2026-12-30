const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const checks = require("../scripts/lib/deploy-checks");
const { expectError, sharedFixture, usd6 } = fx;

// Mainnet's range. The other tests use a wider one (see fixtures.js).
const FIVE_TO_TEN = { minDaoShareBps: 500, maxDaoShareBps: 1000 };
const DAY = 24 * 3600;
const num = (x) => x.toNumber();

describe("RV09 SHARE: the DAO gets 5% to 10% of each startup", function () {
  const ctx = sharedFixture(async () => {
    const c = await fx.deployDaoFixture({ endorserCount: 5, settings: FIVE_TO_TEN });
    await c.dao.approve(c.dao.address, ethers.constants.MaxUint256);
    return c;
  });
  const details = (softCapAmount, hardCapAmount, valuation) => fx.fundingDetails({ softCapAmount, hardCapAmount, valuation });
  const create = (...args) => ctx.fundingMgr.createFundingRequest(details(...args));

  /// Refused, without a fee and without a new request.
  async function expectRefused(...args) {
    const { dao, fundingMgr, deployer } = ctx;
    const state = async () => [await dao.balanceOf(deployer.address), await dao.totalSupply(), await fundingMgr.nextFundingRequestId()].join();
    const before = await state();
    await expectError(create(...args), "DaoShareOutOfRange");
    expect(await state()).to.equal(before);
  }

  it("caps of $150,000 and $250,000 allow a valuation of $2.5M to $3.0M, to the last unit", async function () {
    const caps = [usd6(150_000), usd6(250_000)];
    const [lowest, highest] = [usd6(2_500_000), usd6(3_000_000)];
    await expectRefused(...caps, lowest.sub(1)); // the hard cap would give more than 10%
    await expectRefused(...caps, highest.add(1)); // the soft cap would give less than 5%
    for (const valuation of [lowest, usd6(2_750_000), highest]) await create(...caps, valuation);
    expect(num(await ctx.fundingMgr.nextFundingRequestId())).to.equal(3);
  });

  it("equal caps allow a share of 5% to 10%, and nothing else does", async function () {
    const cap = usd6(200_000);
    for (const valuation of [usd6(2_000_000).sub(1), usd6(4_000_000).add(1), 1]) await expectRefused(cap, cap, valuation);
    for (const valuation of [usd6(2_000_000), usd6(4_000_000)]) await create(cap, cap, valuation);
  });

  it("a hard cap of twice the soft cap leaves one valuation, a higher one leaves none", async function () {
    const { fundingMgr } = ctx;
    const [soft, twice, only] = [usd6(150_000), usd6(300_000), usd6(3_000_000)];
    const near = Array.from({ length: 41 }, (_, i) => only.add(i - 20));
    const far = [usd6(1_500_000), usd6(2_999_999), usd6(3_000_001), usd6(6_000_000)];
    const accepted = async (hard) => {
      const fits = [];
      for (const v of [...near, ...far]) {
        const ok = await fundingMgr.callStatic.createFundingRequest(details(soft, hard, v)).then(() => true, (e) => {
          if (!e.message.includes("DaoShareOutOfRange")) throw e;
          return false;
        });
        if (ok) fits.push(v.toString());
      }
      return fits;
    };
    expect(await accepted(twice)).to.deep.equal([only.toString()]);
    expect(await accepted(twice.add(1))).to.deep.equal([]);
    await create(soft, twice, only);
  });

  it("a request without a valuation keeps its own error", async function () {
    await expectError(create(usd6(150_000), usd6(250_000), 0), "InvalidValuation");
  });

  it("the share after the vote: 5% when only the soft cap is raised, 10% at the hard cap", async function () {
    const { fundingMgr, deployer } = ctx;
    const [soft, hard, valuation] = [usd6(1000), usd6(2000), usd6(20_000)];
    const ids = [];
    for (let i = 0; i < 2; i++) {
      ids.push(await fx.openFundingRequest(ctx, { softCapAmount: soft, hardCapAmount: hard, valuation }));
    }
    // Each ballot counts for $100, a tenth of the soft cap: $1,000 for the first request, $2,100 for the second.
    const voters = await fx.makeVoters(ctx, 21, "1000", "share");
    for (const v of voters.slice(0, 10)) await fx.castVote(fundingMgr, v, ids[0], v.address, true);
    for (const v of voters) await fx.castVote(fundingMgr, v, ids[1], v.address, true);
    await fx.toAfterVoting(fundingMgr, ids[1]);
    const shares = [];
    for (const id of ids) {
      await fundingMgr.connect(deployer).releaseFundingRequest(id);
      await fundingMgr.mintTokensForFundingRequest(id);
      const { details: kept } = await fundingMgr.fundingRequests(id);
      shares.push(num((await fundingMgr.raisedAmount(id)).mul(10_000).div(kept.valuation)));
    }
    expect(shares).to.deep.equal([500, 1000]);
  });
});

describe("RV09 SHARE: the two limits are fixed at deployment", function () {
  const deploy = async (minDaoShareBps, maxDaoShareBps) =>
    (await ethers.getContractFactory("FundingManagerContract"))
      .deploy(fx.fundingConfig({ ...fx.DEFAULT_SETTINGS, minDaoShareBps, maxDaoShareBps }));

  it("the constructor refuses a smallest share of zero or above the largest, and a largest above 100%", async function () {
    for (const [min, max] of [[0, 1000], [0, 0], [1001, 1000], [500, 10_001]]) await expectError(deploy(min, max), "InvalidSettings");
    for (const [min, max] of [[500, 1000], [1000, 1000], [1, 10_000]]) {
      const fm = await deploy(min, max);
      expect([num(await fm.MIN_DAO_SHARE_BPS()), num(await fm.MAX_DAO_SHARE_BPS())]).to.deep.equal([min, max]);
    }
  });

  it("dv-main.js takes over a FundingManagerContract only with the same limits", async function () {
    const [deployer] = await ethers.getSigners();
    const wanted = fx.fundingConfig({ ...fx.DEFAULT_SETTINGS, ...FIVE_TO_TEN });
    const answer = async (min, max) =>
      checks.assertAttachable("FundingManagerContract", await deploy(min, max), deployer.address, wanted).then(() => "taken over", (e) => e.message);
    expect(await answer(500, 1000)).to.equal("taken over");
    expect(await answer(499, 1000)).to.match(/MIN_DAO_SHARE_BPS mismatch/);
    expect(await answer(500, 1001)).to.match(/MAX_DAO_SHARE_BPS mismatch/);
  });
});

describe("RV09 SHARE: a share of each year's profit", function () {
  const ctx = sharedFixture(() => fx.buybackFixture());

  it("two yearly payments add up and leave the startup open, a last one closes it", async function () {
    const { buyback, requestId } = ctx;
    const totals = async () => {
      const { totals: t } = await buyback.requestReport(requestId);
      return [t.paidIn, t.firstPaidAt, t.lastPaidAt, t.closedAt].map(num);
    };
    await fx.paidFiling(ctx, { usd: 12_000 });
    const first = await fx.now();
    expect(await totals()).to.deep.equal([12_000e6, first, first, 0]);

    await fx.increaseTime(365 * DAY);
    await fx.paidFiling(ctx, { usd: 30_500 });
    const second = await fx.now();
    expect(await totals()).to.deep.equal([42_500e6, first, second, 0]);

    await fx.increaseTime(200 * DAY);
    await fx.paidFiling(ctx, { usd: 900_000, last: true });
    const sold = await fx.now();
    expect(await totals()).to.deep.equal([942_500e6, first, sold, sold]);
  });
});
