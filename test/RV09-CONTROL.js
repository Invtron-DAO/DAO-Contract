const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError, expectBlocked, sharedFixture, usd6, paidFiling } = fx;
const checks = require("../scripts/lib/deploy-checks");

const HOUR = 3600;
const DAY = 24 * HOUR;
const ZERO = ethers.constants.AddressZero;
const MAX_PURCHASE = 0;
const INTERVAL = 1;
const PREMIUM = 2;
const num = (x) => x.toNumber();
const last = async (ctx) => num(await ctx.buyback.nextNumber()) - 1;

async function withMoney() {
  const ctx = await fx.buybackFixture();
  await fx.createPool(ctx, "8000000", "8000");
  await paidFiling(ctx, { usd: 500000 });
  await fx.timeTo(num(await ctx.buyback.nextPurchaseAt()));
  await fx.freshPrice(ctx);
  return ctx;
}

/// Seat a new E-CEO through an election; `during` runs while it is Elected and not yet in office.
async function changeCeo(ctx, during = async () => {}) {
  const { dao, gov, startup } = ctx;
  const [next] = await fx.makeVoters(ctx, 1, "100", "new-ceo");
  await ctx.verify(next.address);
  await dao.connect(next).approve(dao.address, ethers.utils.parseUnits("1", 18));
  await fx.freshPrice(ctx);
  await gov.connect(next).applyForCeo();
  await fx.endorseCeo(ctx, 1);
  await gov.connect(startup).voteOnCeoByUser(1, true, startup.address);
  await fx.timeTo(num((await gov.ceoApplications(1)).deadline));
  await gov.finalizeCeoVote(1);
  await during();
  await fx.increaseTime(15 * DAY);
  await gov.activateElectedCeo();
  return next;
}

describe("RV09 CONTROL: limits", function () {
  const ctx = sharedFixture(withMoney);
  const vote = async (n, count) => { for (const e of ctx.board.slice(0, count)) await ctx.buyback.connect(e).voteOnLimit(n); };

  it("start at $10,000, 3 hours and 2%", async function () {
    const { buyback } = ctx;
    expect([num(await buyback.maxPurchase()), num(await buyback.purchaseInterval()), num(await buyback.maxPremiumBps())])
      .to.deep.equal([10000e6, 3 * HOUR, 200]);
  });

  it("change only with both approvals, at once with the vote that passes them", async function () {
    const { buyback, board, startup } = ctx;
    for (const who of [board[0], startup]) await expectError(buyback.connect(who).proposeLimit(MAX_PURCHASE, 20000), "OnlyCeo");
    await buyback.proposeLimit(MAX_PURCHASE, 20000);
    const n = await last(ctx);
    await vote(n, 2);
    expect(num(await buyback.maxPurchase())).to.equal(10000e6);
    await expectError(buyback.connect(startup).voteOnLimit(n), "OnlyEndorser");
    const rc = await (await buyback.connect(board[2]).voteOnLimit(n)).wait();
    expect(num(await buyback.maxPurchase())).to.equal(20000e6);
    expect(num(fx.eventsOf(buyback, rc, "LimitChanged")[0].args.value)).to.equal(20000);
    await expectError(buyback.connect(board[3]).voteOnLimit(n), "LimitProposalNotOpen");
    expect(num((await buyback.purchaseStatus()).size)).to.equal(20000e6); // 0.25% of $8M is $20,025
  });

  it("each of them takes effect on the next purchase", async function () {
    const { buyback } = ctx;
    await buyback.proposeLimit(INTERVAL, HOUR);
    await vote(await last(ctx), 3);
    await buyback.buyBack();
    expect(num(await buyback.nextPurchaseAt()) - num(await buyback.lastPurchaseAt())).to.equal(HOUR);
    const before = (await buyback.purchaseStatus()).minInv;
    await fx.timeTo(num(await buyback.nextPurchaseAt()));
    await fx.freshPrice(ctx);
    const at2 = (await buyback.purchaseStatus()).minInv;
    await buyback.proposeLimit(PREMIUM, 100);
    await vote(await last(ctx), 3);
    expect(num(before)).to.equal(0); // too soon: not worked out
    expect((await buyback.purchaseStatus()).minInv.gt(at2)).to.equal(true);
  });

  for (const [name, limit, lowest, highest] of [["largest purchase", MAX_PURCHASE, 1000, 25000], ["interval", INTERVAL, HOUR, 24 * HOUR], ["premium", PREMIUM, 100, 300]]) {
    it(`the ${name} never leaves its range`, async function () {
      const { buyback } = ctx;
      for (const v of [0, lowest - 1, highest + 1, ethers.constants.MaxUint256]) {
        await expectError(buyback.proposeLimit(limit, v), "LimitOutOfRange");
      }
      for (const v of [lowest, highest]) {
        await buyback.proposeLimit(limit, v);
        await vote(await last(ctx), 3);
      }
    });
  }

  it("a proposal runs for 72 hours, and a new one for the same limit replaces it with fresh votes", async function () {
    const { buyback, board } = ctx;
    await buyback.proposeLimit(INTERVAL, HOUR);
    const first = await last(ctx);
    await vote(first, 2);
    await buyback.proposeLimit(INTERVAL, 2 * HOUR);
    const second = await last(ctx);
    await buyback.proposeLimit(PREMIUM, 150); // another limit does not replace it
    await expectError(buyback.connect(board[2]).voteOnLimit(first), "LimitProposalNotOpen");
    await vote(second, 2);
    expect(num(await buyback.purchaseInterval())).to.equal(3 * HOUR);
    await fx.timeTo(num((await buyback.limitProposals(second)).deadline));
    await expectError(buyback.connect(board[2]).voteOnLimit(second), "LimitProposalNotOpen");
    expect(await buyback.limitProposalOpen(second)).to.equal(false);
  });

  it("a proposal lapses for good when the E-CEO is removed", async function () {
    const { buyback, gov, board } = ctx;
    await buyback.proposeLimit(INTERVAL, HOUR);
    const n = await last(ctx);
    await vote(n, 2);
    for (const e of board.slice(0, 3)) await gov.connect(e).voteToRemoveCeo();
    await expectError(buyback.connect(board[2]).voteOnLimit(n), "LimitProposalNotOpen");
  });

  it("no proposal and no vote during a handover, and none survives it", async function () {
    const { buyback, board } = ctx;
    let n;
    await changeCeo(ctx, async () => {
      await expectError(buyback.proposeLimit(INTERVAL, HOUR), "CeoHandoverFreeze");
      await expectError(buyback.pausePurchases(HOUR), "CeoHandoverFreeze");
    });
    await expectError(buyback.proposeLimit(INTERVAL, HOUR), "OnlyCeo");
    n = await last(ctx);
    await expectError(buyback.connect(board[0]).voteOnLimit(n), "LimitProposalNotOpen");
  });

  it("a proposal made just before a handover cannot be voted through during it", async function () {
    const { buyback, gov, dao, startup, board } = ctx;
    const [next] = await fx.makeVoters(ctx, 1, "100", "next");
    await ctx.verify(next.address);
    await dao.connect(next).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(next).applyForCeo();
    await fx.endorseCeo(ctx, 1);
    await gov.connect(startup).voteOnCeoByUser(1, true, startup.address);
    const end = num((await gov.ceoApplications(1)).deadline);
    await fx.timeTo(end - HOUR);
    await buyback.proposeLimit(INTERVAL, HOUR);
    const n = await last(ctx);
    await fx.timeTo(end);
    await gov.finalizeCeoVote(1);
    await expectError(buyback.connect(board[0]).voteOnLimit(n), "CeoHandoverFreeze");
  });

  it("votes on a filing, a limit and a pause never mix: one counter numbers them all", async function () {
    const { buyback, gov, board } = ctx;
    const filing = await fx.file(ctx, { from: ctx.deployer });
    await buyback.proposeLimit(INTERVAL, HOUR);
    const limit = await last(ctx);
    await buyback.connect(board[0]).voteToPause();
    const pause = num(await buyback.pauseVote());
    expect([limit, pause]).to.deep.equal([filing + 1, filing + 2]);
    await buyback.connect(board[1]).voteOnFiling(filing);
    await expectError(buyback.connect(board[1]).voteOnFiling(limit), "InvalidFiling");
    await expectError(buyback.connect(board[1]).voteOnLimit(filing), "LimitProposalNotOpen");
    await expectError(buyback.connect(board[1]).voteOnLimit(pause), "LimitProposalNotOpen");
    expect([num(await gov.buybackVotesCounted(filing)), num(await gov.buybackVotesCounted(limit)), num(await gov.buybackVotesCounted(pause))])
      .to.deep.equal([1, 0, 1]);
  });
});

describe("RV09 CONTROL: pauses", function () {
  const ctx = sharedFixture(withMoney);

  it("the E-CEO pauses for up to 7 days, and not again until 7 days after the end", async function () {
    const { buyback, board } = ctx;
    await expectError(buyback.connect(board[0]).pausePurchases(DAY), "OnlyCeo");
    for (const d of [0, 7 * DAY + 1]) await expectError(buyback.pausePurchases(d), "InvalidPause");
    const rc = await (await buyback.pausePurchases(7 * DAY)).wait();
    const ev = fx.eventsOf(buyback, rc, "PurchasesPaused")[0].args;
    const end = num(ev.until);
    expect([end, ev.byEndorsers]).to.deep.equal([(await fx.now()) + 7 * DAY, false]);
    await expectBlocked(ctx, "Paused");
    expect(num(await buyback.nextPurchaseAt())).to.equal(end);
    await expectError(buyback.pausePurchases(1), "PauseCooldown");
    await fx.timeTo(end);
    await fx.freshPrice(ctx);
    await buyback.buyBack();
    await expectError(buyback.pausePurchases(1), "PauseCooldown");
    await fx.timeTo(end + 7 * DAY);
    await buyback.pausePurchases(1);
  });

  it("the waiting time also binds the next E-CEO", async function () {
    const { buyback } = ctx;
    let end;
    const next = await changeCeo(ctx, async () => { end = num(await buyback.ceoPausedUntil()); });
    expect(end).to.equal(0);
    await buyback.connect(next).pausePurchases(DAY);
    await expectError(buyback.connect(next).pausePurchases(DAY), "PauseCooldown");
  });

  it("the Endorsers pause for 7 days without the E-CEO, with the votes of a filing", async function () {
    const { buyback, board, payer } = ctx;
    await expectError(buyback.connect(payer).voteToPause(), "OnlyEndorser");
    expect(num(await buyback.pauseVote())).to.equal(0); // a refused call opens nothing
    await buyback.connect(board[0]).voteToPause();
    await expectError(buyback.connect(board[0]).voteToPause(), "EndorserAlreadyVoted");
    await buyback.connect(board[1]).voteToPause();
    await buyback.buyBack(); // two of five: nothing is paused yet
    const rc = await (await buyback.connect(board[2]).voteToPause()).wait();
    const ev = fx.eventsOf(buyback, rc, "PurchasesPaused")[0].args;
    expect([num(ev.until), ev.byEndorsers]).to.deep.equal([(await fx.now()) + 7 * DAY, true]);
    await expectBlocked(ctx, "Paused");
    // not again until 7 days after the end
    await expectError(buyback.connect(board[3]).voteToPause(), "PauseCooldown");
    await fx.timeTo(num(ev.until) + 7 * DAY - 5);
    await expectError(buyback.connect(board[0]).voteToPause(), "PauseCooldown");
    await fx.timeTo(num(ev.until) + 7 * DAY);
    await buyback.connect(board[0]).voteToPause();
  });

  it("a pause vote that does not pass in 72 hours ends, and its votes with it", async function () {
    const { buyback, gov, board } = ctx;
    for (const e of board.slice(0, 2)) await buyback.connect(e).voteToPause();
    const first = num(await buyback.pauseVote());
    await fx.timeTo(num(await buyback.pauseVoteEndsAt()));
    await buyback.connect(board[2]).voteToPause();
    const second = num(await buyback.pauseVote());
    expect(second).to.be.greaterThan(first);
    expect(num(await gov.buybackVotesCounted(second))).to.equal(1);
    expect(num(await buyback.pausedUntil())).to.equal(0);
  });

  it("a one-second pause by the E-CEO does not keep the Endorsers from pausing, and the seat may be empty", async function () {
    const { buyback, gov, board } = ctx;
    await buyback.pausePurchases(1);
    for (const e of board.slice(0, 3)) await gov.connect(e).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ZERO);
    for (const e of board.slice(0, 3)) await buyback.connect(e).voteToPause();
    await expectBlocked(ctx, "Paused");
  });

  it("during a pause payments are accepted, and approvals go on", async function () {
    const { buyback, deployer } = ctx;
    await buyback.pausePurchases(7 * DAY);
    const waiting = num(await buyback.waiting());
    await paidFiling(ctx, { usd: 1000, from: deployer });
    expect(num(await buyback.waiting())).to.equal(waiting + 1000e6);
  });
});

describe("RV09 CONTROL: nobody can take the money out", function () {
  const ctx = sharedFixture(withMoney);

  it("the functions that change state are exactly these", function () {
    const writes = Object.values(ctx.buyback.interface.functions).filter((f) => !f.constant).map((f) => f.name).sort();
    expect(writes).to.deep.equal([
      "buyBack", "confirmFiling", "confirmFilings", "expireFiling", "filePayment", "payFiling", "pausePurchases",
      "proposeLimit", "purchaseAfterPayment", "rejectFiling", "setDao", "voteOnFiling", "voteOnFilings", "voteOnLimit",
      "voteToPause",
    ].sort());
    expect(Object.values(ctx.buyback.interface.functions).some((f) => f.payable)).to.equal(false);
  });

  it("every function as every role: stablecoin only leaves into the pool, for INV that is burned", async function () {
    const { buyback, stable, dao, gov, invUsd, factory, deployer, board, startup, payer, requestId } = ctx;
    await dao.transfer(buyback.address, ethers.utils.parseUnits("2", 18)); // stray INV is not a prize either
    const pair = await factory.getPair(stable.address, dao.address);
    // Something to do for every function: filings to confirm, reject, vote on and pay, and an open limit proposal.
    await ctx.verify(payer.address);
    await fx.freshPrice(ctx);
    const second = await fx.executedFundingRequest(ctx, "second-request", payer);
    const third = await fx.executedFundingRequest(ctx, "third-request", payer);
    const toConfirm = await fx.file(ctx, { usd: 10 });
    const toReject = await fx.file(ctx, { usd: 10, from: payer, requestId: second });
    const alsoToConfirm = await fx.file(ctx, { usd: 10, from: payer, requestId: third });
    for (const n of [toConfirm, toReject, alsoToConfirm]) await fx.endorseFiling(ctx, n);
    const toPay = await fx.confirmedFiling(ctx, { from: deployer, usd: 3000 });
    const toVote = await fx.file(ctx, { usd: 10, from: deployer, requestId: second });
    const alsoToVote = await fx.file(ctx, { usd: 10, from: deployer, requestId: third });
    await buyback.proposeLimit(MAX_PURCHASE, 25000);
    const x = ethers.utils.id("x");
    const good = {
      buyBack: [], confirmFiling: [toConfirm], filePayment: [requestId, usd6(10), false, x], payFiling: [toPay, usd6(3000)],
      rejectFiling: [toReject, x], voteOnFiling: [toVote], proposeLimit: [INTERVAL, HOUR], voteOnLimit: [await last(ctx)],
      voteToPause: [], pausePurchases: [60], setDao: [dao.address], purchaseAfterPayment: [], expireFiling: [toVote],
      confirmFilings: [[alsoToConfirm]], voteOnFilings: [[alsoToVote]],
    };
    const junk = { uint256: [0, 1, ethers.constants.MaxUint256], "uint256[]": [[], [0, 1], [ethers.constants.MaxUint256]], uint8: [0, 1, 2], bool: [true, false, true], bytes32: [x, x, x], address: [deployer.address, dao.address, stable.address] };
    const roles = { ceo: deployer, endorser: board[0], startup, payer, stranger: ctx.signers[9] };
    // Pausing comes last, or it would stop the purchases for all others.
    const names = Object.keys(good).filter((n) => !/pause/i.test(n)).concat("pausePurchases", "voteToPause");
    const worked = new Set();
    for (const name of [...names, "filePayment"]) { // again at the end, when paying has freed a slot
      const [f] = Object.values(buyback.interface.functions).filter((g) => g.name === name);
      for (const [role, who] of Object.entries(roles)) {
        for (const args of [good[name], ...[0, 1, 2].map((i) => f.inputs.map((input) => junk[input.type][i]))]) {
          const read = async () => [await stable.balanceOf(buyback.address), await stable.balanceOf(pair),
            await stable.balanceOf(who.address), await dao.balanceOf(buyback.address), await dao.totalSupply()];
          const [money, pool, own, inv, supply] = await read();
          if (!(await buyback.connect(who)[name](...args).then(() => true, () => false))) continue;
          worked.add(name);
          const [money1, pool1, own1, inv1, supply1] = await read();
          const label = `${role} ${name}`;
          expect(own1.lte(own), label).to.equal(true); // no caller ever receives stablecoin
          expect(money.sub(money1).add(own.sub(own1)).toString(), label).to.equal(pool1.sub(pool).toString());
          expect(inv1.toString(), label).to.equal(inv.toString());
          expect(supply1.lt(supply), label).to.equal(pool1.gt(pool)); // INV is burned exactly when money is spent
        }
      }
    }
    // Every function really ran, except the three that nobody can call in this state.
    expect(names.filter((n) => !worked.has(n))).to.deep.equal(["setDao", "purchaseAfterPayment", "expireFiling"]);
    // These two skip what they cannot do instead of failing: they did their work, too.
    expect(await fx.filingStatus(ctx, alsoToConfirm)).to.equal("Confirmed");
    expect(num(await gov.buybackVotesCounted(alsoToVote))).to.equal(2); // the E-CEO, who is an Endorser too, and board[0]

    // Nor through the tokens: the contract has given no allowance to anyone.
    for (const who of [...Object.values(roles), dao, gov, invUsd]) {
      expect(num(await stable.allowance(buyback.address, who.address))).to.equal(0);
      expect(num(await dao.allowance(buyback.address, who.address))).to.equal(0);
    }
    await expectError(dao.transferFrom(buyback.address, deployer.address, 1), "ERC20InsufficientAllowance");
  });
});

describe("RV09 CONTROL: wiring", function () {
  let ctx;
  before(async () => { ctx = await fx.deployDaoFixture({ endorserCount: 3 }); });
  const deploy = async (a, b) => (await ethers.getContractFactory("BuybackManager")).deploy(a, b);

  it("refuses a zero address, a wallet, and a factory that is none", async function () {
    const { stable, factory, dao, signers } = ctx;
    await expectError(deploy(ZERO, factory.address), "ZeroAddress");
    await expectError(deploy(stable.address, ZERO), "ZeroAddress");
    await expectError(deploy(signers[5].address, factory.address), "InvalidAddress");
    await expectError(deploy(stable.address, signers[5].address), "InvalidAddress");
    await deploy(stable.address, dao.address).then(() => { throw new Error("accepted a wrong factory"); }, () => {});
  });

  it("setDao: the deployer, once, and only a DAO that names this contract", async function () {
    const { stable, factory, dao, buyback, signers } = ctx;
    const other = await deploy(stable.address, factory.address);
    await expectError(other.connect(signers[1]).setDao(dao.address), "OnlyDeployer");
    await expectError(other.setDao(ZERO), "DaoAddressZero");
    await expectError(other.setDao(dao.address), "BuybackMismatch");
    await expectError(buyback.setDao(dao.address), "DaoAlreadySet");
  });

  it("the deploy checks accept the right wiring and refuse a wrong one", async function () {
    const { stable, factory, dao, gov, fundingMgr, buyback } = ctx;
    const want = { stablecoin: stable.address, factory: factory.address, governance: gov.address, fundingMgr: fundingMgr.address };
    await checks.assertBuybackWiring(dao, buyback, want);
    const refused = async (b, w) => expect(await checks.assertBuybackWiring(dao, b, w).then(() => "", (e) => e.message)).to.match(/mismatch/);
    await refused(await deploy(stable.address, factory.address), want);
    for (const key of Object.keys(want)) await refused(buyback, { ...want, [key]: dao.address });
  });

  it("the deploy checks refuse a token that is not USDC with 6 decimals, and a missing contract", async function () {
    const { stable, factory, signers } = ctx;
    const message = (...a) => checks.assertBuybackPool(ethers.provider, ...a).then(() => "", (e) => e.message);
    expect(await message(stable.address, factory.address)).to.match(/mUSD with 6/);
    expect(await message(signers[5].address, factory.address)).to.match(/No contract at _stablecoin/);
    expect(await message(stable.address, signers[5].address)).to.match(/No contract at _uniswapV2Factory/);
  });
});
