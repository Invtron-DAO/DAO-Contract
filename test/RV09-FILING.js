const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError, sharedFixture, usd6, file, filingStatus } = fx;

const HOUR = 3600;
const DAY = 24 * HOUR;
const EVIDENCE = ethers.utils.id("evidence");
const num = (x) => x.toNumber();
const at = async (ctx, n, field) => num((await ctx.buyback.getFiling(n)).filing[field]);

describe("RV09 FILING: who may file, and for what", function () {
  const ctx = sharedFixture(() => fx.buybackFixture());

  it("the startup of an Executed request and the E-CEO, nobody else", async function () {
    const { buyback, startup, deployer, payer, board, requestId } = ctx;
    for (const who of [payer, board[0]]) await expectError(file(ctx, { from: who }), "OnlyStartupOrCeo");
    const rc = await (await buyback.connect(startup).filePayment(requestId, usd6(5), false, EVIDENCE)).wait();
    const a = fx.eventsOf(buyback, rc, "PaymentFiled")[0].args;
    expect([num(a.number), num(a.requestId), a.filer, a.byCeo, num(a.amount), a.last, a.evidenceHash])
      .to.deep.equal([1, requestId, startup.address, false, 5e6, false, EVIDENCE]);
    const { filing } = await buyback.getFiling(await file(ctx, { from: deployer }));
    expect([filing.filer, filing.byCeo]).to.deep.equal([deployer.address, true]);
  });

  it("only for an existing, Executed request, with evidence, and with an amount unless it is the last", async function () {
    const { buyback, startup, requestId } = ctx;
    const f = buyback.connect(startup);
    await expectError(f.filePayment(requestId + 1, 1, false, EVIDENCE), "InvalidFundingId");
    await fx.freshPrice(ctx);
    const open = await fx.openFundingRequest(ctx, {}, startup);
    await expectError(f.filePayment(open, 1, false, EVIDENCE), "FundingRequestNotExecuted");
    await expectError(f.filePayment(requestId, 0, false, EVIDENCE), "ZeroAmount");
    await expectError(f.filePayment(requestId, 1, false, ethers.constants.HashZero), "ZeroHash");
    await f.filePayment(requestId, 0, true, EVIDENCE);
  });

  it("one open filing each per request, through every open step", async function () {
    const { buyback, deployer } = ctx;
    const a = await file(ctx);
    const b = await file(ctx, { from: deployer }); // the E-CEO's own slot
    for (const from of [ctx.startup, deployer]) await expectError(file(ctx, { from }), "FilingOpen");
    await fx.endorseFiling(ctx, a);
    await expectError(file(ctx), "FilingOpen");
    await buyback.confirmFiling(a);
    await expectError(file(ctx), "FilingOpen");
    await buyback.connect(ctx.payer).payFiling(a, usd6(50000));
    expect(await filingStatus(ctx, a)).to.equal("Paid");
    expect(await file(ctx)).to.equal(b + 1);
  });

  it("a number that is not a filing is refused everywhere", async function () {
    const { buyback, board, payer } = ctx;
    await buyback.proposeLimit(1, 2 * HOUR); // number 1 is a limit proposal
    for (const n of [0, 1, 99]) {
      await expectError(buyback.connect(board[0]).voteOnFiling(n), "InvalidFiling");
      await expectError(buyback.confirmFiling(n), "InvalidFiling");
      await expectError(buyback.rejectFiling(n, EVIDENCE), "InvalidFiling");
      await expectError(buyback.expireFiling(n), "InvalidFiling");
      await expectError(buyback.connect(payer).payFiling(n, 0), "InvalidFiling");
      expect((await buyback.getFiling(n)).status).to.equal(0);
    }
  });
});

describe("RV09 FILING: the Endorsers' approval", function () {
  describe("a floor above the majority (4 of 5, majority 3)", function () {
    const ctx = sharedFixture(() => fx.buybackFixture({ settings: { endorserVotesForFundingPass: 4 } }));
    it("one vote below the floor does not approve", async function () {
      const { buyback, board } = ctx;
      const n = await file(ctx);
      for (const e of board.slice(0, 3)) await buyback.connect(e).voteOnFiling(n);
      expect(await filingStatus(ctx, n)).to.equal("Pending");
      await buyback.connect(board[3]).voteOnFiling(n);
      expect(await filingStatus(ctx, n)).to.equal("Endorsed");
    });
  });

  describe("a floor below the majority (3 of 8, majority 5)", function () {
    const ctx = sharedFixture(() => fx.buybackFixture({ endorserCount: 8 }));

    it("the floor alone does not approve", async function () {
      const { buyback, board } = ctx;
      const n = await file(ctx);
      for (const e of board.slice(0, 4)) await buyback.connect(e).voteOnFiling(n);
      expect(await filingStatus(ctx, n)).to.equal("Pending"); // 4 of 8 is not more than half
      const rc = await (await buyback.connect(board[4]).voteOnFiling(n)).wait();
      expect(await filingStatus(ctx, n)).to.equal("Endorsed");
      expect(num(fx.eventsOf(buyback, rc, "FilingEndorsed")[0].args.votes)).to.equal(5);
    });

    it("votes of Endorsers who left or fell below their minimum holding do not count", async function () {
      const { buyback, gov, dao, board, payer } = ctx;
      const n = await file(ctx);
      for (const e of board.slice(0, 4)) await buyback.connect(e).voteOnFiling(n);
      await gov.connect(board[0]).renounceEndorserShip();
      await fx.sellBelowBar(dao, gov, board[1], payer, ethers.utils.parseUnits("5", 18));
      expect(num(await gov.buybackVotesCounted(n))).to.equal(2);
      expect(await gov.buybackEndorsersVoted(n, board[0].address)).to.equal(false);
      // 6 eligible, 2 counted: one more vote makes 3 of 6, which is not more than half
      await buyback.connect(board[4]).voteOnFiling(n);
      expect(await filingStatus(ctx, n)).to.equal("Pending");
      await buyback.connect(board[5]).voteOnFiling(n);
      expect(await filingStatus(ctx, n)).to.equal("Endorsed");
    });
  });

  describe("on the small board", function () {
    const ctx = sharedFixture(() => fx.buybackFixture());

    it("only eligible Endorsers, once each, and only through the BuybackManager", async function () {
      const { buyback, gov, board, payer } = ctx;
      const n = await file(ctx);
      await expectError(buyback.connect(payer).voteOnFiling(n), "OnlyEndorser");
      await buyback.connect(board[0]).voteOnFiling(n);
      await expectError(buyback.connect(board[0]).voteOnFiling(n), "EndorserAlreadyVoted");
      await expectError(gov.connect(board[1]).endorseBuyback(board[1].address, n, 0), "OnlyBuybackWallet");
    });

    it("an Endorser cannot vote on its own startup's filing, whoever filed it", async function () {
      const { buyback, board, deployer } = ctx;
      const [own] = board;
      await ctx.verify(own.address);
      await ctx.dao.transfer(own.address, ethers.utils.parseUnits("1", 18));
      const id = await fx.executedFundingRequest(ctx, "own-startup", own);
      for (const from of [own, deployer]) {
        const n = await file(ctx, { from, requestId: id });
        await expectError(buyback.connect(own).voteOnFiling(n), "SelfVoting");
        await buyback.connect(board[1]).voteOnFiling(n);
      }
    });

    it("runs for 72 hours, then the filing expires and a new one can be made", async function () {
      const { buyback, board } = ctx;
      const n = await file(ctx);
      const end = (await at(ctx, n, "filedAt")) + 72 * HOUR;
      expect(num((await buyback.getFiling(n)).deadline)).to.equal(end);
      await buyback.connect(board[0]).voteOnFiling(n);
      await fx.timeTo(end - 2);
      await expectError(buyback.expireFiling(n), "FilingNotLapsed");
      await fx.timeTo(end);
      await expectError(buyback.connect(board[1]).voteOnFiling(n), "FilingNotPending");
      expect(await filingStatus(ctx, n)).to.equal("Expired");
      const rc = await (await buyback.connect(ctx.payer).expireFiling(n)).wait();
      expect(fx.eventsOf(buyback, rc, "FilingExpired").length).to.equal(1);
      await expectError(buyback.expireFiling(n), "FilingNotLapsed"); // recorded once
      const next = await file(ctx);
      expect(num(await ctx.gov.buybackVotesCounted(next))).to.equal(0); // the old vote stays behind
    });

    it("a new filing records the expiry of the one before", async function () {
      const { buyback, startup, requestId } = ctx;
      const n = await file(ctx);
      await fx.increaseTime(73 * HOUR);
      const rc = await (await buyback.connect(startup).filePayment(requestId, 1, false, EVIDENCE)).wait();
      expect(num(fx.eventsOf(buyback, rc, "FilingExpired")[0].args.number)).to.equal(n);
    });
  });
});

describe("RV09 FILING: the E-CEO's decision", function () {
  const ctx = sharedFixture(async () => {
    const c = await fx.buybackFixture();
    c.number = await file(c);
    return c;
  });

  it("comes after the Endorsers and is the E-CEO's alone", async function () {
    const { buyback, number, board, startup } = ctx;
    await expectError(buyback.confirmFiling(number), "FilingNotEndorsed");
    await expectError(buyback.rejectFiling(number, EVIDENCE), "FilingNotEndorsed");
    await fx.endorseFiling(ctx, number);
    for (const who of [board[0], startup]) {
      await expectError(buyback.connect(who).confirmFiling(number), "OnlyCeo");
      await expectError(buyback.connect(who).rejectFiling(number, EVIDENCE), "OnlyCeo");
    }
    await buyback.confirmFiling(number);
    await expectError(buyback.confirmFiling(number), "FilingNotEndorsed");
    await expectError(buyback.rejectFiling(number, EVIDENCE), "FilingNotEndorsed");
  });

  it("a rejection carries its reason and frees the slot", async function () {
    const { buyback, number } = ctx;
    await fx.endorseFiling(ctx, number);
    const reason = ethers.utils.formatBytes32String("EVIDENCE");
    const rc = await (await buyback.rejectFiling(number, reason)).wait();
    expect(fx.eventsOf(buyback, rc, "FilingRejected")[0].args.reason).to.equal(reason);
    await expectError(buyback.connect(ctx.payer).payFiling(number, usd6(50000)), "FilingNotPayable");
    await file(ctx);
  });

  it("has 7 days, to the second", async function () {
    const { buyback, number } = ctx;
    await fx.endorseFiling(ctx, number);
    const end = (await at(ctx, number, "endorsedAt")) + 7 * DAY;
    expect(num((await buyback.getFiling(number)).deadline)).to.equal(end);
    const snap = await ethers.provider.send("evm_snapshot", []);
    await ethers.provider.send("evm_setNextBlockTimestamp", [end]);
    await buyback.confirmFiling(number, { gasLimit: 500000 });
    expect(await filingStatus(ctx, number)).to.equal("Confirmed");
    await ethers.provider.send("evm_revert", [snap]);
    await ethers.provider.send("evm_setNextBlockTimestamp", [end + 1]);
    await expectError(buyback.confirmFiling(number, { gasLimit: 500000 }), "FilingNotEndorsed");
    expect(await filingStatus(ctx, number)).to.equal("Expired");
  });

  it("the 7 days stand still while the seat is empty, and the filing cannot expire", async function () {
    const { buyback, gov, board, number } = ctx;
    await fx.endorseFiling(ctx, number);
    for (const e of board.slice(0, 3)) await gov.connect(e).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ethers.constants.AddressZero);
    await fx.increaseTime(60 * DAY);
    expect(await filingStatus(ctx, number)).to.equal("Endorsed");
    await expectError(buyback.expireFiling(number), "FilingNotLapsed");
    await expectError(buyback.confirmFiling(number), "OnlyCeo");
    expect(num((await buyback.getFiling(number)).deadline)).to.be.greaterThan(await fx.now());
  });

  it("a filing that had expired before the seat became empty stays expired", async function () {
    const { buyback, gov, board, startup, requestId, number } = ctx;
    await fx.endorseFiling(ctx, number);
    await fx.increaseTime(8 * DAY);
    for (const e of board.slice(0, 3)) await gov.connect(e).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ethers.constants.AddressZero);
    expect(await filingStatus(ctx, number)).to.equal("Expired");
    await fx.increaseTime(20 * DAY);
    expect(await filingStatus(ctx, number)).to.equal("Expired");
    await buyback.connect(startup).filePayment(requestId, usd6(1), false, EVIDENCE); // the slot is free
  });

  it("not during a handover; the successor has what is left of the 7 days", async function () {
    const { buyback, gov, dao, startup } = ctx;
    const [next] = await fx.makeVoters(ctx, 1, "100", "successor");
    await ctx.verify(next.address);
    await dao.connect(next).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await fx.freshPrice(ctx);
    await gov.connect(next).applyForCeo();
    await fx.endorseCeo(ctx, 1);
    await gov.connect(startup).voteOnCeoByUser(1, true, startup.address);
    const end = num((await gov.ceoApplications(1)).deadline);
    await fx.timeTo(end - 2 * DAY);
    // The E-CEO's own slot: the startup's filing of the setup is still open.
    const n = await file(ctx, { from: ctx.deployer });
    await fx.endorseFiling(ctx, n);
    await fx.timeTo(end);
    await gov.finalizeCeoVote(1);

    await expectError(buyback.confirmFiling(n), "CeoHandoverFreeze");
    await expectError(buyback.rejectFiling(n, EVIDENCE), "CeoHandoverFreeze");
    await expectError(file(ctx, { from: ctx.deployer }), "CeoHandoverFreeze");
    await fx.increaseTime(15 * DAY);
    expect(await filingStatus(ctx, n)).to.equal("Endorsed");
    await gov.activateElectedCeo();
    const deadline = num((await buyback.getFiling(n)).deadline);
    expect(deadline - (await fx.now())).to.be.within(5 * DAY - HOUR, 5 * DAY + HOUR); // two of the seven days had run
    await fx.timeTo(deadline - 10);
    await buyback.connect(next).confirmFiling(n);
    expect(await filingStatus(ctx, n)).to.equal("Confirmed");
  });
});

describe("RV09 FILING: payment", function () {
  const ctx = sharedFixture(async () => {
    const c = await fx.buybackFixture();
    c.number = await file(c);
    return c;
  });

  it("only the approved amount, only after confirmation, only once", async function () {
    const { buyback, payer, number, stable } = ctx;
    const pay = (usd) => buyback.connect(payer).payFiling(number, usd6(usd));
    await expectError(pay(50000), "FilingNotPayable");
    await fx.endorseFiling(ctx, number);
    await expectError(pay(50000), "FilingNotPayable");
    await buyback.confirmFiling(number);
    for (const usd of [49999, 50001, 0]) await expectError(pay(usd), "WrongPaymentAmount");
    const rc = await (await pay(50000)).wait();
    const a = fx.eventsOf(buyback, rc, "FilingPaid")[0].args;
    expect([num(a.number), num(a.requestId), a.payer, num(a.amount), a.last])
      .to.deep.equal([number, ctx.requestId, payer.address, 50000e6, false]);
    expect(num(await stable.balanceOf(buyback.address))).to.equal(50000e6);
    expect(num(await buyback.waiting())).to.equal(50000e6);
    await expectError(pay(50000), "FilingNotPayable");
  });

  it("without the allowance or the money it fails and stays payable", async function () {
    const { buyback, stable, board, payer, number } = ctx;
    await fx.endorseFiling(ctx, number);
    await buyback.confirmFiling(number);
    await expectError(buyback.connect(board[0]).payFiling(number, usd6(50000)), "ERC20InsufficientAllowance");
    await stable.setFrozen(true); // a paused stablecoin
    await expectError(buyback.connect(payer).payFiling(number, usd6(50000)), "frozen");
    await stable.setFrozen(false);
    await stable.setCutBps(1); // a stablecoin that keeps a share: less arrives than was approved
    await expectError(buyback.connect(payer).payFiling(number, usd6(50000)), "WrongPaymentAmount");
    expect(await filingStatus(ctx, number)).to.equal("Confirmed");
  });

  it("after 30 days it is overdue: a new filing is possible, and both can be paid, by anyone", async function () {
    const { buyback, stable, number, payer, startup, requestId } = ctx;
    await fx.endorseFiling(ctx, number);
    await buyback.confirmFiling(number);
    const end = (await at(ctx, number, "confirmedAt")) + 30 * DAY;
    expect(num((await buyback.getFiling(number)).deadline)).to.equal(end);
    await fx.timeTo(end - 5);
    await expectError(file(ctx, { usd: 20000 }), "FilingOpen");
    await fx.timeTo(end + 1);
    expect(await filingStatus(ctx, number)).to.equal("Overdue");
    const second = await fx.confirmedFiling(ctx, { usd: 20000 });
    await fx.increaseTime(200 * DAY);
    await buyback.connect(payer).payFiling(number, usd6(50000));
    await buyback.connect(startup).payFiling(second, usd6(20000));
    expect(num((await buyback.requestReport(requestId)).totals.paidIn)).to.equal(70000e6);
    expect(num(await stable.balanceOf(buyback.address))).to.equal(70000e6);
  });
});

describe("RV09 FILING: closing a startup on record", function () {
  const ctx = sharedFixture(() => fx.buybackFixture());
  const report = async () => {
    const { funded, totals: t } = await ctx.buyback.requestReport(ctx.requestId);
    return { funded: num(funded), paidIn: num(t.paidIn), closedAt: num(t.closedAt), first: num(t.firstPaidAt), last: num(t.lastPaidAt) };
  };

  it("a last filing of zero closes it when the E-CEO confirms, with nothing to pay", async function () {
    const { buyback, deployer, requestId } = ctx;
    const n = await file(ctx, { from: deployer, usd: 0, last: true });
    await fx.endorseFiling(ctx, n);
    expect((await report()).closedAt).to.equal(0);
    const rc = await (await buyback.confirmFiling(n)).wait();
    const closed = fx.eventsOf(buyback, rc, "RequestClosed")[0].args;
    expect([num(closed.requestId), num(closed.number), num(closed.paidIn)]).to.deep.equal([requestId, n, 0]);
    expect(num(fx.eventsOf(buyback, rc, "FilingConfirmed")[0].args.payBy)).to.equal(0);
    expect(await filingStatus(ctx, n)).to.equal("Closed");
    expect((await report()).closedAt).to.equal(await fx.now());
    await expectError(buyback.connect(ctx.payer).payFiling(n, 0), "FilingNotPayable");
  });

  it("a last filing with an amount closes it when it is paid, even late", async function () {
    const { buyback, payer } = ctx;
    const n = await fx.confirmedFiling(ctx, { usd: 3000, last: true });
    await fx.increaseTime(90 * DAY);
    expect((await report()).closedAt).to.equal(0);
    await buyback.connect(payer).payFiling(n, usd6(3000));
    const r = await report();
    const paidAt = await fx.now();
    expect([r.paidIn, r.closedAt, r.first, r.last]).to.deep.equal([3000e6, paidAt, paidAt, paidAt]);
    expect(r.funded).to.be.greaterThan(0);
  });

  it("is only a record: later payments count and do not move the date", async function () {
    const { buyback, dao, startup, invUsd, requestId } = ctx;
    const n = await file(ctx, { usd: 0, last: true });
    await fx.endorseFiling(ctx, n);
    await buyback.confirmFiling(n);
    const { closedAt } = await report();
    await fx.increaseTime(DAY);
    const later = await fx.paidFiling(ctx, { usd: 700, last: true });
    const r = await report();
    expect([r.paidIn, r.closedAt]).to.deep.equal([700e6, closedAt]);
    expect(await filingStatus(ctx, later)).to.equal("Paid");
    // conversions of the closed request go on
    await fx.freshPrice(ctx);
    await fx.increaseTime(HOUR);
    await invUsd.connect(startup).approve(dao.address, 1000);
    await dao.connect(startup).exchangeInvUsdForInv(requestId, 1000);
  });

  it("a request that was not executed reports nothing", async function () {
    await fx.freshPrice(ctx);
    const id = await fx.openFundingRequest(ctx, {}, ctx.startup);
    const { funded, totals } = await ctx.buyback.requestReport(id);
    expect([num(funded), num(totals.paidIn), num(totals.closedAt)]).to.deep.equal([0, 0, 0]);
  });
});
