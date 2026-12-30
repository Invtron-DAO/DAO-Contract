const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, fundingDetails, expectError, executedFundingRequest, asBuybackManager } = require("./fixtures");

describe("B-3: buy-back burn and agreement hash", function () {
  it("createFundingRequest requires a non-zero agreementHash", async function () {
    const { fundingMgr } = await deployDaoFixture();
    await expectError(
      fundingMgr.createFundingRequest(fundingDetails({ agreementHash: ethers.constants.HashZero })),
      "AgreementHashRequired"
    );
  });

  it("stores the agreementHash in the request", async function () {
    const ctx = await deployDaoFixture();
    const hash = ethers.utils.id("signed agreement v1");
    const id = await openFundingRequest(ctx, { agreementHash: hash });
    const req = await ctx.fundingMgr.fundingRequests(id);
    expect(req.details.agreementHash).to.equal(hash);
  });

  it("burnForBuyback burns the BuybackManager's INV and emits BuybackBurned", async function () {
    const ctx = await deployDaoFixture();
    const { dao, buyback } = ctx;
    const id = await executedFundingRequest(ctx);
    const asBuyback = await asBuybackManager(ctx, "10");
    const amt = ethers.utils.parseUnits("10", 18);
    const supply = await dao.totalSupply();
    const rc = await (await asBuyback.burnForBuyback(id, amt)).wait();
    const ev = rc.events.find((e) => e.event === "BuybackBurned");
    expect(ev.args.requestId.toString()).to.equal(String(id));
    expect(ev.args.burner).to.equal(buyback.address);
    expect(ev.args.amount.toString()).to.equal(amt.toString());
    expect((await dao.totalSupply()).toString()).to.equal(supply.sub(amt).toString());
  });

  it("rejects unknown request ids and zero amounts", async function () {
    const ctx = await deployDaoFixture();
    const id = await executedFundingRequest(ctx);
    const asBuyback = await asBuybackManager(ctx, "10");
    await expectError(asBuyback.burnForBuyback(id + 1, 1), "InvalidFundingId");
    await expectError(asBuyback.burnForBuyback(id, 0), "ZeroAmount");
  });

  it("cannot burn tokens that are vote-locked", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, verify } = ctx;
    const open = await openFundingRequest(ctx);
    const [w] = await makeVoters(ctx, 1, "100", "burner");
    await verify(w.address);
    await castVote(fundingMgr, w, open, w.address, true);
    await expectError(dao.connect(w).burn(1), "TokensLocked");
  });
});
