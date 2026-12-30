const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError } = fx;

const E18 = (x) => ethers.utils.parseUnits(String(x), 18);
const ZERO = ethers.constants.AddressZero;

/// A fresh wallet holding 100 INV.
async function holder(ctx, tag) {
  const [w] = await fx.makeVoters(ctx, 1, "100", `buyback-${tag}`);
  return w;
}

describe("RV09 BUYBACK: only the BuybackManager records a burn", function () {
  it("the deployer cannot record a buy-back against a request that was never funded (PoC)", async function () {
    const ctx = await fx.deployDaoFixture();
    const { dao } = ctx;
    const id = await fx.openFundingRequest(ctx);
    const supply = await dao.totalSupply();
    await expectError(dao.burnForBuyback(id, E18(1000000)), "OnlyBuybackWallet");
    // Even as the BuybackManager: the request is not Executed.
    const asBuyback = await fx.asBuybackManager(ctx, "1");
    await expectError(asBuyback.burnForBuyback(id, 1), "FundingRequestNotExecuted");
    expect((await dao.totalSupply()).toString()).to.equal(supply.toString());
  });

  it("the address is fixed at deployment: nobody can name another one", async function () {
    const { dao, buyback } = await fx.deployDaoFixture({ endorserCount: 3 });
    expect(await dao.buybackWallet()).to.equal(buyback.address);
    expect(Object.keys(dao.functions).filter((f) => /setBuyback/i.test(f))).to.deep.equal([]);
    expect(Object.keys(dao.interface.events).filter((e) => /BuybackWalletSet/.test(e))).to.deep.equal([]);
  });

  it("records a burn for an Executed request only", async function () {
    const ctx = await fx.deployDaoFixture();
    const { dao, buyback } = ctx;
    const executed = await fx.executedFundingRequest(ctx, "buyback-voter");
    const open = await fx.openFundingRequest(ctx);
    const asBuyback = await fx.asBuybackManager(ctx, "2");

    await expectError(asBuyback.burnForBuyback(open, 1), "FundingRequestNotExecuted");
    await expectError(dao.burnForBuyback(executed, 1), "OnlyBuybackWallet");
    const rc = await (await asBuyback.burnForBuyback(executed, E18(1))).wait();
    const ev = fx.eventsOf(dao, rc, "BuybackBurned")[0];
    expect([ev.args.requestId.toNumber(), ev.args.burner]).to.deep.equal([executed, buyback.address]);
  });

  it("anyone burns their own INV with no buy-back event", async function () {
    const ctx = await fx.deployDaoFixture();
    const { dao } = ctx;
    const w = await holder(ctx, "plain");
    const supply = await dao.totalSupply();
    const rc = await (await dao.connect(w).burn(E18(40))).wait();
    expect(rc.logs.length).to.equal(1);
    const [transfer] = fx.eventsOf(dao, rc, "Transfer");
    expect([transfer.args.from, transfer.args.to]).to.deep.equal([w.address, ZERO]);
    expect((await dao.balanceOf(w.address)).toString()).to.equal(E18(60).toString());
    expect((await dao.totalSupply()).toString()).to.equal(supply.sub(E18(40)).toString());
  });

  it("locked INV cannot be burned", async function () {
    const ctx = await fx.deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id = await fx.openFundingRequest(ctx);
    const w = await holder(ctx, "locked");
    await fx.castVote(fundingMgr, w, id, w.address, true);
    await expectError(dao.connect(w).burn(1), "TokensLocked");
  });
});
