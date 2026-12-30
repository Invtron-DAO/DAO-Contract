const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError, expectBlocked, sharedFixture, usd6, paidFiling } = fx;

const HOUR = 3600;
const DAY = 24 * HOUR;
const E18 = (x) => ethers.utils.parseUnits(String(x), 18);
const s = (x) => x.toString();
const num = (x) => x.toNumber();
const usdPrice = (x) => BigInt(Math.round(x * 1e8)); // feed answer, 8 decimals

/// What Uniswap v2 gives for `size` stablecoin units.
function quote(size, stableReserve, invReserve) {
  const net = ethers.BigNumber.from(size).mul(997);
  return net.mul(invReserve).div(ethers.BigNumber.from(stableReserve).mul(1000).add(net));
}

/// Put the feed at `usd` for longer than the one-hour average, then publish a fresh round.
async function settlePrice(ctx, usd) {
  await fx.freshPrice(ctx, usdPrice(usd));
  await fx.increaseTime(HOUR + 60);
  await fx.freshPrice(ctx);
}

const purchases = (ctx, rc) => fx.eventsOf(ctx.buyback, rc, "BuybackPurchase").map((e) => e.args);
const buy = async (ctx, who = ctx.payer) => (await ctx.buyback.connect(who).buyBack()).wait();
const left = async (ctx, n) => num((await ctx.buyback.getFiling(n)).filing.left);

async function withPool(pool = [], options) {
  const ctx = await fx.buybackFixture(options);
  ctx.pair = await fx.createPool(ctx, ...pool);
  await fx.freshPrice(ctx);
  return ctx;
}

describe("RV09 PURCHASE: buying and burning", function () {
  const ctx = sharedFixture(() => withPool());

  it("a payment makes the first purchase at once: 0.25% of the pool, all of it burned and credited", async function () {
    const { buyback, dao, stable, pair, payer, requestId } = ctx;
    const n = await fx.confirmedFiling(ctx);
    const supply = await dao.totalSupply();
    const rc = await (await buyback.connect(payer).payFiling(n, usd6(50000))).wait();

    const out = quote(usd6(10000), usd6(4000000), E18(4000));
    const [p] = purchases(ctx, rc);
    expect([num(p.number), num(p.requestId), num(p.stablecoinSpent), num(p.moneyLeft)]).to.deep.equal([n, requestId, 10000e6, 40000e6]);
    expect([s(p.invBurned), s(p.refPrice)]).to.deep.equal([s(out), s(E18(1000))]);
    expect(s(supply.sub(await dao.totalSupply()))).to.equal(s(out));
    const [b] = fx.eventsOf(dao, rc, "BuybackBurned");
    expect([num(b.args.requestId), b.args.burner, s(b.args.amount)]).to.deep.equal([requestId, buyback.address, s(out)]);
    expect(num(await stable.balanceOf(pair.address))).to.equal(4010000e6);
    expect(num(await stable.balanceOf(buyback.address))).to.equal(40000e6);
    expect(s(await dao.balanceOf(buyback.address))).to.equal("0");
    const { totals } = await buyback.requestReport(requestId);
    expect([num(totals.paidIn), num(totals.spent), s(totals.invBurned)]).to.deep.equal([50000e6, 10000e6, s(out)]);
    expect(num(await buyback.waiting())).to.equal(40000e6);
  });

  it("a payment sent with the wallet's own gas estimate buys too, also with the longest price history", async function () {
    const { buyback, payer } = ctx;
    const n = await fx.confirmedFiling(ctx);
    for (let i = 0; i < 26; i++) { await fx.increaseTime(100); await fx.freshPrice(ctx); }
    const c = buyback.connect(payer);
    const gasLimit = await c.estimateGas.payFiling(n, usd6(50000));
    // Too little for the purchase: refused, and not paid without it.
    await expectError(c.payFiling(n, usd6(50000), { gasLimit: gasLimit.sub(100000) }), "NotEnoughGas");
    const rc = await (await c.payFiling(n, usd6(50000), { gasLimit })).wait();
    expect(fx.eventsOf(buyback, rc, "BuybackPurchase").length).to.equal(1);
    // The purchase takes well under half of what is set aside for it.
    expect(num(rc.gasUsed)).to.be.lessThan(num(await buyback.PURCHASE_GAS()) * 0.7);
  });

  it("anyone can call it, every 3 hours and no sooner; the view says when and what", async function () {
    const { buyback } = ctx;
    await paidFiling(ctx);
    const next = num(await buyback.lastPurchaseAt()) + 3 * HOUR;
    expect(num(await buyback.nextPurchaseAt())).to.equal(next);
    await expectBlocked(ctx, "TooSoon");
    await fx.timeTo(next);
    await fx.freshPrice(ctx);
    const plan = await buyback.purchaseStatus();
    const [p] = purchases(ctx, await buy(ctx, ctx.signers[9]));
    expect([plan.blocked, num(plan.size), s(plan.expectedInv)]).to.deep.equal([0, num(p.stablecoinSpent), s(p.invBurned)]);
    expect(plan.minInv.lte(p.invBurned)).to.equal(true);
    await expectBlocked(ctx, "TooSoon");
  });

  it("several payments on one day share one clock, the oldest first, and a remainder below $100 is spent", async function () {
    const { buyback } = ctx;
    const a = await paidFiling(ctx, { usd: 20050 });
    const b = await paidFiling(ctx, { usd: 4000 }); // cannot buy at once: the first payment just did
    const c = await paidFiling(ctx, { usd: 50 });
    expect([await left(ctx, a), await left(ctx, b), await left(ctx, c)]).to.deep.equal([10050e6, 4000e6, 50e6]);
    const spent = [];
    while (!(await buyback.waiting()).isZero()) {
      await expectBlocked(ctx, "TooSoon");
      await fx.timeTo(num(await buyback.nextPurchaseAt()));
      await fx.freshPrice(ctx);
      const [p] = purchases(ctx, await buy(ctx));
      spent.push([num(p.number), num(p.stablecoinSpent) / 1e6]);
    }
    // The pool grew by $10,000 with the first purchase, but the largest purchase is $10,000.
    expect(spent).to.deep.equal([[a, 10000], [a, 50], [b, 4000], [c, 50]]);
    await expectBlocked(ctx, "NothingWaiting");
    expect(num(await ctx.stable.balanceOf(buyback.address))).to.equal(0);
  });

  it("INV or stablecoin sent straight to the contract changes nobody's totals", async function () {
    const { buyback, stable, dao, payer, requestId } = ctx;
    await stable.connect(payer).transfer(buyback.address, usd6(777));
    await dao.transfer(buyback.address, E18(3));
    await expectBlocked(ctx, "NothingWaiting");
    await paidFiling(ctx, { usd: 5000 });
    const { totals } = await buyback.requestReport(requestId);
    expect([num(totals.paidIn), num(totals.spent)]).to.deep.equal([5000e6, 5000e6]);
    expect(s(totals.invBurned)).to.equal(s(quote(usd6(5000), usd6(4000000), E18(4000))));
    expect(s(await dao.balanceOf(buyback.address))).to.equal(s(E18(3))); // neither burned nor credited
    expect(num(await stable.balanceOf(buyback.address))).to.equal(777e6);
    await expectBlocked(ctx, "NothingWaiting");
  });

  it("payments of two requests are credited to the right one", async function () {
    const { buyback, dao, deployer, requestId } = ctx;
    const other = await fx.executedFundingRequest(ctx, "second-request");
    await paidFiling(ctx, { usd: 1000 });
    await paidFiling(ctx, { usd: 2000, from: deployer, requestId: other });
    await fx.timeTo(num(await buyback.nextPurchaseAt()));
    await fx.freshPrice(ctx);
    const rc = await buy(ctx);
    expect(num(fx.eventsOf(dao, rc, "BuybackBurned")[0].args.requestId)).to.equal(other);
    const spentOf = async (id) => num((await buyback.requestReport(id)).totals.spent);
    expect([await spentOf(requestId), await spentOf(other)]).to.deep.equal([1000e6, 2000e6]);
  });

  it("a call that re-enters the contract fails", async function () {
    const { buyback, stable, payer } = ctx;
    await paidFiling(ctx); // $40,000 left
    const second = await fx.confirmedFiling(ctx, { from: ctx.deployer, usd: 9000 });
    await fx.timeTo(num(await buyback.nextPurchaseAt()));
    await fx.freshPrice(ctx);
    const reentered = ethers.utils.id("ReentrancyGuardReentrantCall()").slice(0, 10);
    for (const [name, args] of [["buyBack", []], ["payFiling", [second, usd6(9000)]]]) {
      const snap = await ethers.provider.send("evm_snapshot", []);
      await stable.setHook(buyback.address, buyback.interface.encodeFunctionData(name, args));
      const rc = await buy(ctx); // the stablecoin calls back in the middle of the purchase
      expect(purchases(ctx, rc).length).to.equal(1);
      expect(await stable.hookSucceeded()).to.equal(false);
      expect(await stable.hookResult()).to.equal(reentered);
      await ethers.provider.send("evm_revert", [snap]);
    }
    await stable.setHook(buyback.address, buyback.interface.encodeFunctionData("buyBack", []));
    await buyback.connect(payer).payFiling(second, usd6(9000)); // and in the middle of a payment
    expect(await stable.hookResult()).to.equal(reentered);
    await expectError(buyback.purchaseAfterPayment(), "OnlySelf");
  });
});

describe("RV09 PURCHASE: size and price limits", function () {
  // [pool in dollars, INV in it, payment, size of the first purchase]
  for (const [pool, inv, usd, size] of [
    [1000000, 1000, 50000, 2500], // the share of the pool
    [8000000, 8000, 50000, 10000], // the largest purchase
    [8000000, 8000, 9999, 9999], // the money left
    [40000, 40, 50000, 100], // the smallest pool that works
  ]) {
    it(`pool of $${pool}, payment of $${usd}: buys for $${size}`, async function () {
      const ctx = await withPool([String(pool), String(inv)]);
      const n = await paidFiling(ctx, { usd });
      expect(await left(ctx, n)).to.equal((usd - size) * 1e6);
    });
  }

  describe("in a pool that is too thin or too dear", function () {
    const ctx = sharedFixture(() => fx.buybackFixture());
    const pay = async (usd, inv, amount = 50000) => {
      ctx.pair = await fx.createPool(ctx, usd, inv);
      await fx.freshPrice(ctx);
      return paidFiling(ctx, { usd: amount });
    };

    it("below $40,000 it waits, also for the end of a payment, until somebody adds liquidity", async function () {
      const n = await pay("39999", "39.999", 60);
      expect(await left(ctx, n)).to.equal(60e6);
      await expectBlocked(ctx, "PoolTooThin");
      await ctx.stable.connect(ctx.payer).transfer(ctx.pair.address, usd6(1));
      await ctx.pair.sync();
      await buy(ctx);
      expect(await left(ctx, n)).to.equal(0);
    });

    it("1.4% above the reference is still bought", async function () {
      const n = await pay("4056000", "4000");
      expect(await left(ctx, n)).to.equal(40000e6);
    });

    it("1.5% above, with fee and price movement, is not", async function () {
      const n = await pay("4060000", "4000");
      expect(await left(ctx, n)).to.equal(50000e6); // the payment stands
      await expectBlocked(ctx, "PriceTooHigh");
    });

    it("less INV than the pool promised: checked against what really arrived", async function () {
      const n = await pay("4056000", "4000");
      await fx.timeTo(num(await ctx.buyback.nextPurchaseAt()));
      await fx.freshPrice(ctx);
      await ctx.pair.setShortBps(200);
      expect(await fx.blockedBy(ctx)).to.equal("PriceTooHigh"); // the first purchase moved the price already
      await ctx.stable.mint(ctx.pair.address, 0);
      await ctx.dao.transfer(ctx.pair.address, E18(60)); // cheaper again, so only the short delivery is wrong
      await ctx.pair.sync();
      expect(await fx.blockedBy(ctx)).to.equal("None");
      await ctx.pair.setShortBps(400);
      await expectError(ctx.buyback.buyBack(), "PurchaseBlocked(8)");
      expect(await left(ctx, n)).to.equal(40000e6);
    });
  });

  it("while there is no pool, payments are accepted and purchases wait", async function () {
    const ctx = await fx.buybackFixture();
    const n = await paidFiling(ctx);
    expect(await left(ctx, n)).to.equal(50000e6);
    await fx.freshPrice(ctx);
    await expectBlocked(ctx, "NoPool");
    await fx.createPool(ctx);
    await buy(ctx);
    expect(await left(ctx, n)).to.equal(40000e6);
  });

  it("amounts are right with a stablecoin of 18 decimals too", async function () {
    const { deployer, payer } = await fx.deployDaoFixture({ endorserCount: 3 }).then((c) => ({ ...c, payer: c.signers[5] }));
    const token = await (await ethers.getContractFactory("MockStablecoin")).deploy(18);
    const factory = await (await ethers.getContractFactory("MockUniswapV2Factory")).deploy();
    const b = await (await ethers.getContractFactory("BuybackManager")).deploy(token.address, factory.address);
    expect(s(await b.maxPurchase())).to.equal(s(E18(10000)));
    expect([deployer.address, payer.address].includes(await b.deployer())).to.equal(true);
    const tooFine = await (await ethers.getContractFactory("MockStablecoin")).deploy(19);
    await expectError((await ethers.getContractFactory("BuybackManager")).deploy(tooFine.address, factory.address), "InvalidSettings");
  });
});

describe("RV09 PURCHASE: the reference price", function () {
  const ctx = sharedFixture(async () => {
    const c = await withPool();
    c.number = await paidFiling(c);
    await fx.timeTo(num(await c.buyback.nextPurchaseAt()));
    return c;
  });

  it("is the lower of the average and the latest round", async function () {
    const { dao } = ctx;
    await fx.freshPrice(ctx);
    expect(s(await dao.buybackReferencePrice())).to.equal(s(E18(1000)));
    await fx.freshPrice(ctx, usdPrice(900)); // sudden fall: the average is still about $1,000
    expect(s(await dao.buybackReferencePrice())).to.equal(s(E18(900)));
    expect((await dao.getLatestUsdPrice()).gt(E18(990))).to.equal(true);
    await expectBlocked(ctx, "PriceTooHigh"); // the pool still asks $1,000
    await fx.increaseTime(2 * HOUR);
    await fx.freshPrice(ctx, usdPrice(1100)); // sudden rise: the average counts
    const ref = await dao.buybackReferencePrice();
    expect(s(ref)).to.equal(s(await dao.getLatestUsdPrice()));
    expect(ref.lt(E18(910))).to.equal(true);
  });

  it("without a valid price purchases wait and payments are still accepted", async function () {
    const { dao, buyback, number } = ctx;
    await fx.increaseTime(2 * DAY);
    await expectError(dao.buybackReferencePrice(), "OracleStale");
    await expectBlocked(ctx, "NoValidPrice");
    await paidFiling(ctx, { usd: 500 });
    expect(num(await buyback.waiting())).to.equal(40500e6);
    await fx.freshPrice(ctx);
    await buy(ctx);
    expect(await left(ctx, number)).to.equal(30000e6);
  });
});

describe("RV09 PURCHASE: the jump guard", function () {
  const guard = async (ctx) => Number(ethers.utils.formatUnits(await ctx.buyback.guardPrice(), 18));
  const guardLimit = async (ctx) => Number(ethers.utils.formatUnits(await ctx.buyback.guardPriceLimit(), 18));

  it("starts at the DAO's price of the deployment", async function () {
    const { buyback, dao } = await fx.deployDaoFixture({ endorserCount: 3 });
    expect(s(await buyback.guardPrice())).to.equal(s(await dao.lastPrice()));
    expect(num(await buyback.guardPriceAt())).to.be.greaterThan(0);
  });

  describe("a first purchase with the price at twice the stored one", function () {
    const ctx = sharedFixture(async () => {
      const c = await fx.buybackFixture();
      await fx.createPool(c, "8000000", "4000"); // $2,000 per INV, like the new price
      c.number = await fx.confirmedFiling(c);
      await settlePrice(c, 2000);
      return c;
    });

    it("waits, moves the stored price by one step a day, and then starts by itself", async function () {
      const { buyback, payer, number } = ctx;
      await buyback.connect(payer).payFiling(number, usd6(50000)); // moved the guard, bought nothing
      expect(await left(ctx, number)).to.equal(50000e6);
      expect(await guard(ctx)).to.equal(1300); // the request took more than two days: 30%
      expect(num(await buyback.lastPurchaseAt())).to.equal(0); // not a purchase
      await expectBlocked(ctx, "PriceJump");
      const start = num(await buyback.guardPriceAt());
      for (const step of [1560, 1872]) { // 20% a day at most
        await fx.timeTo(num(await buyback.guardPriceAt()) + DAY - 5);
        await fx.freshPrice(ctx);
        await expectBlocked(ctx, "PriceJump"); // not a second before the day is over
        await fx.timeTo(num(await buyback.guardPriceAt()) + DAY);
        expect((await buyback.purchaseStatus()).movesGuard).to.equal(true);
        expect(purchases(ctx, await buy(ctx)).length).to.equal(0);
        expect(Math.round(await guard(ctx))).to.equal(step);
        expect(await left(ctx, number)).to.equal(50000e6);
      }
      // $2,000 is now less than 10% above the stored price: it took two days, as the instructions say
      expect(num(await buyback.guardPriceAt()) - start).to.be.within(2 * DAY, 2 * DAY + 60);
      expect(purchases(ctx, await buy(ctx)).length).to.equal(1);
      expect(await left(ctx, number)).to.equal(40000e6);
    });

    it("moves only for a call that is ready to buy: not while no money waits, in a pause, or without a price", async function () {
      const { buyback, payer, number } = ctx;
      const still = async (reason) => { await expectBlocked(ctx, reason); expect(await guard(ctx)).to.equal(1000); };
      await still("NothingWaiting");
      await buyback.pausePurchases(DAY);
      await buyback.connect(payer).payFiling(number, usd6(50000));
      await still("Paused");
      await fx.increaseTime(DAY);
      await fx.freshPrice(ctx);
      await fx.increaseTime(2 * DAY);
      await still("NoValidPrice");
      await fx.freshPrice(ctx);
      await buy(ctx);
      expect(await guard(ctx)).to.equal(1300);
    });
  });

  describe("in normal use", function () {
    const ctx = sharedFixture(() => withPool());

    it("a feed that rises after every purchase lifts the stored price by at most one step a day", async function () {
      const { buyback } = ctx;
      await paidFiling(ctx, { usd: 900000 });
      const start = await guard(ctx);
      const from = num(await buyback.guardPriceAt());
      let moves = 0;
      for (let i = 0; i < 16; i++) {
        const before = [await guard(ctx), num(await buyback.guardPriceAt())];
        const limit = await guardLimit(ctx);
        await fx.freshPrice(ctx, usdPrice(limit * 1.5)); // always far above what is allowed
        await fx.increaseTime(3 * HOUR);
        await fx.freshPrice(ctx);
        await buyback.buyBack().catch(() => {});
        const after = [await guard(ctx), num(await buyback.guardPriceAt())];
        if (after[1] !== before[1]) {
          moves++;
          expect(after[1] - before[1]).to.be.at.least(DAY);
          expect(after[0] / before[0]).to.be.at.most(1.3 + 1e-9);
        }
      }
      const days = Math.floor((num(await buyback.guardPriceAt()) - from) / DAY);
      expect(moves).to.be.within(1, days);
      expect(await guard(ctx)).to.be.at.most(start * 1.3 ** moves + 1e-6);
    });

    it("after a year without purchases the limit is still 30%, and purchases start again by themselves", async function () {
      const { buyback } = ctx;
      await paidFiling(ctx, { usd: 5000 });
      await fx.increaseTime(365 * DAY);
      expect((await guardLimit(ctx)) / (await guard(ctx))).to.be.closeTo(1.3, 1e-9);
      const n = await fx.confirmedFiling(ctx, { usd: 5000 });
      await settlePrice(ctx, 1000);
      await buyback.connect(ctx.payer).payFiling(n, usd6(5000));
      expect(await left(ctx, n)).to.equal(0);
    });

    it("a lower price needs no guard and pulls the stored price down with the next purchase", async function () {
      const { dao, buyback, pair } = ctx;
      await paidFiling(ctx);
      await fx.timeTo(num(await buyback.guardPriceAt()) + DAY + HOUR);
      await settlePrice(ctx, 500);
      await dao.transfer(pair.address, E18(4100)); // the pool follows
      await pair.sync();
      expect(purchases(ctx, await buy(ctx)).length).to.equal(1);
      expect(await guard(ctx)).to.equal(500);
    });
  });
});
