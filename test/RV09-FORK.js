// The buy-back purchases against the real USDC and Uniswap v2 contracts, on a fork of mainnet.
// Runs only with FORK_RPC_URL set (any mainnet RPC endpoint; a public one is enough):
//   FORK_RPC_URL=https://... npx hardhat test test/RV09-FORK.js
// FORK_BLOCK fixes the block (the endpoint must still have it); without it the latest block is used.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const fx = require("./fixtures");
const checks = require("../scripts/lib/deploy-checks");
const { usd6, expectError, expectBlocked } = fx;

const URL = process.env.FORK_RPC_URL;
const HOUR = 3600;
const num = (x) => x.toNumber();
const E18 = (x) => ethers.utils.parseUnits(String(x), 18);
const USDC_BALANCES_SLOT = 9; // FiatTokenV2_2.balanceAndBlacklistStates

const PAIR_ABI = [
  "function getReserves() view returns (uint112, uint112, uint32)", "function token0() view returns (address)",
  "function mint(address to) returns (uint256)", "function burn(address to) returns (uint256, uint256)",
  "function swap(uint256, uint256, address, bytes)", "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)", "function transfer(address, uint256) returns (bool)",
];

(URL ? describe : describe.skip)("RV09 FORK: purchases in the real Uniswap v2 pool with real USDC", function () {
  this.timeout(300000);
  const ctx = {};
  let snapshot;

  async function setUsdc(address, amount) {
    const slot = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["address", "uint256"], [address, USDC_BALANCES_SLOT]));
    await ethers.provider.send("hardhat_setStorageAt", [checks.MAINNET_STABLECOIN, slot, ethers.utils.hexZeroPad(amount.toHexString(), 32)]);
  }

  before(async function () {
    const forking = { jsonRpcUrl: URL, ...(process.env.FORK_BLOCK ? { blockNumber: Number(process.env.FORK_BLOCK) } : {}) };
    await network.provider.request({ method: "hardhat_reset", params: [{ forking }] });
    await checks.assertBuybackPool(ethers.provider, checks.MAINNET_STABLECOIN, checks.MAINNET_UNISWAP_V2_FACTORY);
    const [signer] = await ethers.getSigners();
    const stable = new ethers.Contract(checks.MAINNET_STABLECOIN, [
      "function balanceOf(address) view returns (uint256)", "function transfer(address, uint256) returns (bool)",
      "function approve(address, uint256) returns (bool)", "function allowance(address, address) view returns (uint256)",
      "function pauser() view returns (address)", "function pause()", "function unpause()",
      "function blacklister() view returns (address)", "function blacklist(address)",
    ], signer);
    const factory = new ethers.Contract(checks.MAINNET_UNISWAP_V2_FACTORY, [
      "function getPair(address, address) view returns (address)", "function createPair(address, address) returns (address)",
    ], signer);
    // Example price for this test: $0.20 per INV.
    Object.assign(ctx, await fx.buybackFixture({
      settings: { feedPrice: 2n * 10n ** 7n }, pool: { stable, factory }, endorserHoldingInv: "60000",
      walletInv: "60000", voterInv: "1200000", mint: setUsdc,
    }));
  });
  beforeEach(async function () { snapshot = await ethers.provider.send("evm_snapshot", []); });
  afterEach(async function () { await ethers.provider.send("evm_revert", [snapshot]); });
  after(async function () { await network.provider.request({ method: "hardhat_reset", params: [] }); });

  /// An example pool, $4.0M beside 20M INV; `owner` gets all of its liquidity.
  async function openPool(owner, usd = 4_000_000, inv = 20_000_000) {
    const { factory, stable, dao, deployer } = ctx;
    await factory.createPair(stable.address, dao.address);
    const pair = new ethers.Contract(await factory.getPair(stable.address, dao.address), PAIR_ABI, deployer);
    await setUsdc(deployer.address, usd6(usd));
    await stable.transfer(pair.address, usd6(usd));
    await dao.transfer(pair.address, E18(inv));
    await pair.mint(owner);
    ctx.stableIs0 = (await pair.token0()) === stable.address;
    return pair;
  }
  /// Reserves as [stablecoin, INV].
  async function reserves(pair) {
    const [a, b] = await pair.getReserves();
    return ctx.stableIs0 ? [a, b] : [b, a];
  }
  const out = (x, X, Y) => x.mul(997).mul(Y).div(X.mul(1000).add(x.mul(997)));

  it("waits without a pool, then buys exactly what Uniswap quotes, and burns it", async function () {
    const { buyback, dao, stable, requestId, payer } = ctx;
    const n = await fx.paidFiling(ctx, { usd: 25000 });
    await fx.freshPrice(ctx);
    await expectBlocked(ctx, "NoPool");
    const pair = await openPool(payer.address);
    const [U, V] = await reserves(pair);
    const supply = await dao.totalSupply();
    await buyback.buyBack();
    const bought = out(usd6(10000), U, V);
    expect(supply.sub(await dao.totalSupply()).toString()).to.equal(bought.toString());
    expect((await buyback.requestReport(requestId)).totals.invBurned.toString()).to.equal(bought.toString());
    expect(num(await stable.balanceOf(buyback.address))).to.equal(15000e6);
    // the page's figures: about 0.55% above the pool price, and the pool moves by about 0.5%
    const paidPrice = 10000 / Number(ethers.utils.formatUnits(bought, 18));
    expect(paidPrice / 0.2 - 1).to.be.within(0.0054, 0.0057);
    const [U1, V1] = await reserves(pair);
    expect((Number(U1) / Number(V1)) / (Number(U) / Number(V)) - 1).to.be.within(0.0048, 0.0052);
    expect(await fx.filingStatus(ctx, n)).to.equal("Paid");
  });

  it("three purchases with a feed that stands still, then it waits", async function () {
    const { buyback, payer } = ctx;
    await openPool(payer.address);
    await fx.freshPrice(ctx);
    await fx.paidFiling(ctx, { usd: 100000 }); // buys once
    let count = 1;
    for (let i = 0; i < 4; i++) {
      await fx.timeTo(num(await buyback.lastPurchaseAt()) + 3 * HOUR);
      await fx.freshPrice(ctx);
      if ((await fx.blockedBy(ctx)) !== "None") break;
      await buyback.buyBack();
      count++;
    }
    expect(count).to.equal(3);
    await expectBlocked(ctx, "PriceTooHigh");
  });

  it("while Circle has paused USDC or blocked the contract, the money waits and nothing else breaks", async function () {
    const { buyback, stable, payer, requestId } = ctx;
    const as = async (address) => {
      await ethers.provider.send("hardhat_impersonateAccount", [address]);
      await ethers.provider.send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]);
      return stable.connect(await ethers.getSigner(address));
    };
    await fx.paidFiling(ctx, { usd: 25000 });
    await openPool(payer.address);
    await fx.freshPrice(ctx);
    const pauser = await as(await stable.pauser());
    await pauser.pause();
    await expectError(buyback.buyBack(), "paused");
    await fx.confirmedFiling(ctx, { usd: 10 }); // approvals go on
    await pauser.unpause();
    await buyback.buyBack();
    await (await as(await stable.blacklister())).blacklist(buyback.address);
    await fx.timeTo(num(await buyback.nextPurchaseAt()));
    await fx.freshPrice(ctx);
    await expectError(buyback.buyBack(), "blacklisted");
    expect(num((await buyback.requestReport(requestId)).totals.spent)).to.equal(10000e6);
  });

  // The attacker does what an exact model of the pool found best: buy INV with `push` dollars, add liquidity of `add`
  // times the pool, let the purchase run, take the liquidity out, sell INV back. Counted at the true price of $0.20,
  // before gas. Ten times the pool is $40M of borrowed USDC; more gains hardly anything. Uniswap's own share of the
  // pool fee (switched on) is taken when liquidity is added or removed, so an owner gains a little less than the model.
  describe("attacks: gain in percent of one purchase", function () {
    /// @param share Part of the pool the attacker owns from the start.
    /// @param refPrice What the feed says; the pool stands at $0.20.
    async function attack({ share = 0, push = 0, add = 0, refPrice = 0.2 }) {
      const { buyback, stable, dao, payer, deployer } = ctx;
      const me = ctx.signers[9]; // no Endorser: only the money counts
      const pair = await openPool(payer.address);
      const p = pair.connect(me);
      if (share) await pair.connect(payer).transfer(me.address, (await pair.balanceOf(payer.address)).mul(share * 1000).div(1000));
      if (refPrice !== 0.2) { // a wrong feed that the jump guard already follows
        await fx.freshPrice(ctx, BigInt(Math.round(refPrice * 1e8)));
        await fx.increaseTime(2 * HOUR);
      }
      await fx.freshPrice(ctx);
      const number = await fx.confirmedFiling(ctx, { usd: 200000 });
      await fx.freshPrice(ctx);
      await setUsdc(me.address, usd6(100_000_000));
      await dao.transfer(me.address, E18(400_000_000).sub(await dao.balanceOf(me.address)));

      const [U0, V0] = await reserves(pair);
      const worth = async () => { // everything the attacker holds, at $0.20
        const [U, V] = await reserves(pair);
        const lp = Number(await pair.balanceOf(me.address)) / Number(await pair.totalSupply());
        const usd = Number(await stable.balanceOf(me.address)) + lp * Number(U);
        const inv = Number(await dao.balanceOf(me.address)) + lp * Number(V);
        return usd / 1e6 + (inv / 1e18) * 0.2;
      };
      const before = await worth();
      const swap = async (fromStable, amount) => {
        const [U, V] = await reserves(pair);
        const got = fromStable ? out(amount, U, V) : out(amount, V, U);
        await (fromStable ? stable : dao).connect(me).transfer(pair.address, amount);
        const zeroOut = fromStable !== ctx.stableIs0; // is the token that comes out token0?
        await p.swap(zeroOut ? got : 0, zeroOut ? 0 : got, me.address, "0x");
        return got;
      };

      const bought = push ? await swap(true, usd6(push)) : ethers.constants.Zero;
      const ownLp = await pair.balanceOf(me.address);
      if (add) {
        const [U, V] = await reserves(pair);
        await stable.connect(me).transfer(pair.address, U.mul(add));
        await dao.connect(me).transfer(pair.address, V.mul(add));
        await p.mint(me.address);
      }
      await buyback.connect(payer).payFiling(number, usd6(200000));
      const spent = 200000 - num((await buyback.getFiling(number)).filing.left) / 1e6;
      if (add) {
        await p.transfer(pair.address, (await pair.balanceOf(me.address)).sub(ownLp));
        await p.burn(me.address);
      }
      // Sell back the INV it bought, in steps, as long as that pays.
      let best = await worth();
      if (push) {
        for (let i = 0; i < 40; i++) {
          const snap = await ethers.provider.send("evm_snapshot", []);
          await swap(false, bought.div(10));
          const now = await worth();
          if (now <= best) { await ethers.provider.send("evm_revert", [snap]); break; }
          best = now;
        }
      }
      expect([Number(U0) / 1e6, Number(V0) / 1e18].map(Math.round)).to.deep.equal([4_000_000, 20_000_000]);
      expect(spent, "the purchase ran").to.be.greaterThan(9000);
      expect(deployer.address).to.not.equal(me.address);
      return ((best - before) / spent) * 100;
    }

    // What is left without buying much first is ordinary arbitrage: selling into the 0.5% that the purchase moved.
    it("an outsider with own money who buys for $2000 before and sells after gains less than $4", async function () {
      expect(await attack({ push: 2000 })).to.be.below(0.04);
    });
    for (const push of [10000, 20000, 28000]) {
      it(`an outsider with own money who buys for $${push} before and sells after loses`, async function () {
        expect(await attack({ push })).to.be.below(0);
      });
    }

    for (const [name, options, least, most] of [
      ["an outsider who swells the pool with $40M of borrowed money: at most 0.35%", { push: 4000, add: 10 }, 0.2, 0.35],
      ["the owner of half of the liquidity: about 1%", { share: 0.5, push: 33000, add: 10 }, 0.8, 1.05],
      ["the owner of 90%: about 2%", { share: 0.9, push: 33000, add: 10 }, 1.5, 1.85],
      ["the owner of half, reference 10% too high: about 4%", { share: 0.5, push: 230000, add: 10, refPrice: 0.22 }, 3.4, 4.5],
      ["the owner of 90%, reference 10% too high: about 9%", { share: 0.9, push: 228000, add: 1, refPrice: 0.22 }, 8, 9.7],
    ]) {
      it(name, async function () {
        expect(await attack(options)).to.be.within(least, most);
      });
    }

    it("pushed further than the price limit allows, the purchase does not run at all", async function () {
      await expectError(attack({ share: 0.5, push: 45000 }), "the purchase ran");
    });
  });
});
