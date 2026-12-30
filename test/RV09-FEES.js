const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError, sharedFixture } = fx;

const E18 = (x) => ethers.utils.parseUnits(String(x), 18);
const s = (x) => x.toString();

/// One applicant with 20,000 INV, verified for every role, and a treasury of its own.
async function setup(feedPrice) {
  const ctx = await fx.deployDaoFixture({ endorserCount: 5, endorserHoldingInv: "10000", settings: { feedPrice } });
  [ctx.applicant, ctx.treasury] = await fx.makeVoters(ctx, 2, "20000", "fees");
  await ctx.verify(ctx.applicant.address);
  await ctx.dao.setTreasuryOwner(ctx.treasury.address);
  await ctx.dao.connect(ctx.applicant).approve(ctx.dao.address, E18(20000));
  return ctx;
}

const submit = (c) => c.fundingMgr.connect(c.applicant).createFundingRequest(fx.fundingDetails());
const PAY = {
  "funding request": [200, submit],
  "Endorser application": [200, (c) => c.gov.connect(c.applicant).registerEndorserCandidate()],
  "E-CEO application": [100, (c) => c.gov.connect(c.applicant).applyForCeo()],
};

/// Pay one fee; returns what each side lost or got, and the event.
async function pay(ctx, call) {
  const { dao, applicant, treasury } = ctx;
  const read = async () => [await dao.balanceOf(applicant.address), await dao.balanceOf(treasury.address), await dao.totalSupply()];
  const [a0, t0, s0] = await read();
  const rc = await (await call(ctx)).wait();
  const [a1, t1, s1] = await read();
  return { paid: a0.sub(a1), got: t1.sub(t0), burned: s0.sub(s1), events: fx.eventsOf(dao, rc, "FeePaid"), rc };
}

describe("RV09 FEES: half to the treasury, half burned", function () {
  // $6 per INV makes $200 an odd number of units (33.333... INV).
  for (const [price, name] of [[1000n * 10n ** 8n, "$1,000"], [6n * 10n ** 8n, "$6"]]) {
    describe(`at ${name} per INV`, function () {
      const ctx = sharedFixture(() => setup(price));
      for (const [what, [usd, call]] of Object.entries(PAY)) {
        it(`${what}: $${usd}, split in two`, async function () {
          const r = await pay(ctx, call);
          const fee = E18(usd).mul(E18(1)).div(ethers.BigNumber.from(price * 10n ** 10n));
          expect(s(r.paid)).to.equal(s(fee));
          expect(s(r.burned)).to.equal(s(fee.div(2)));
          expect(s(r.got)).to.equal(s(fee.sub(fee.div(2)))); // the odd unit goes to the treasury
          expect(s(r.got.add(r.burned))).to.equal(s(r.paid));
          expect(r.events.length).to.equal(1);
          const { payer, treasury, toTreasury, burned } = r.events[0].args;
          expect([payer, treasury]).to.deep.equal([ctx.applicant.address, ctx.treasury.address]);
          expect([s(toTreasury), s(burned)]).to.deep.equal([s(r.got), s(r.burned)]);
          expect(fx.eventsOf(ctx.dao, r.rc, "BuybackBurned").length).to.equal(0);
        });
      }
    });
  }

  it("after a conversion, the burned half of a fee frees none of the yearly mint limit", async function () {
    const ctx = await setup(1000n * 10n ** 8n);
    const id = await fx.executedFundingRequest(ctx);
    await ctx.dao.exchangeInvUsdForInv(id, (await ctx.dao.getExchangeState(id)).remaining.div(10));
    const before = await ctx.dao.yearlyMintState();
    expect(before.minted.gt(0)).to.equal(true);
    expect((await pay(ctx, submit)).burned.gt(0)).to.equal(true);
    expect(s(await ctx.dao.yearlyMintState())).to.equal(s(before));
  });

  it("the odd unit is really covered: the $200 fee at $6 is odd", function () {
    expect(s(E18(200).mul(E18(1)).div(E18(6)).mod(2))).to.equal("1");
  });

  describe("refusals and the mint cap", function () {
    const ctx = sharedFixture(() => setup(1000n * 10n ** 8n));

    it("a fee from locked INV is refused, also when half of it would be free", async function () {
      const { dao, fundingMgr, applicant, deployer } = ctx;
      const id = await fx.openFundingRequest(ctx);
      await fx.castVote(fundingMgr, applicant, id, applicant.address, true); // locks the whole balance
      const supply = await dao.totalSupply();
      const add = (amount) => dao.connect(deployer).transfer(applicant.address, amount);
      await expectError(submit(ctx), "FeeNeedsUnlockedTokens");
      await add(E18("0.1")); // half of the fee is free
      await expectError(submit(ctx), "FeeNeedsUnlockedTokens");
      await add(E18("0.1").sub(1)); // one unit short
      await expectError(submit(ctx), "FeeNeedsUnlockedTokens");
      expect(s(await dao.totalSupply())).to.equal(s(supply));
      await add(1);
      await submit(ctx);
    });

    it("a fee above the allowance or the balance is refused", async function () {
      const { dao, applicant, deployer } = ctx;
      await dao.connect(applicant).approve(dao.address, E18("0.2").sub(1));
      await expectError(submit(ctx), "ERC20InsufficientAllowance");
      await dao.connect(applicant).approve(dao.address, E18("0.2"));
      await dao.connect(applicant).transfer(deployer.address, E18(20000).sub(E18("0.15")));
      await expectError(submit(ctx), "ERC20InsufficientBalance");
    });

    it("the burned half does not count toward the yearly mint limit", async function () {
      const before = await ctx.dao.yearlyMintState();
      await pay(ctx, submit);
      expect(s(await ctx.dao.yearlyMintState())).to.equal(s(before));
    });

    it("each amount is kept in one place", async function () {
      expect(s(await ctx.dao.FUNDING_REQUEST_FEE())).to.equal(s(E18(200)));
      expect(s(await ctx.gov.ENDORSER_APPLICATION_FEE())).to.equal(s(E18(200)));
      expect(s(await ctx.gov.CEO_APPLICATION_FEE())).to.equal(s(E18(100)));
      expect(ctx.fundingMgr.FUNDING_REQUEST_FEE).to.equal(undefined);
    });
  });
});
