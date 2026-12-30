const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, fundingDetails, makeVoters, castVote, toAfterVoting, now, endorseFunding } = require("./fixtures");

const E18 = ethers.BigNumber.from(10).pow(18);
const refreshFeed = async (feed) => feed.pushRound(100000, (await now()) - 3600);

async function events(contract, tx, name) {
  const r = await tx.wait();
  return r.logs.filter((l) => l.address === contract.address).map((l) => contract.interface.parseLog(l)).filter((e) => e.name === name);
}

async function setup() {
  const ctx = await deployDaoFixture({ endorserHoldingInv: "11000000", settings: { minValidPrice: 1, feedPrice: 100000 } });
  const { fundingMgr } = ctx;
  await ctx.dao.approve(ctx.dao.address, E18.mul(200_000));
  await ctx.dao.setDailyLimitPercent(100); // a request takes the limit in force when it is submitted
  await fundingMgr.createFundingRequest(fundingDetails({ softCapAmount: 100e6, hardCapAmount: 300e6, dailyLimitPercent: 100 }));
  const id = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
  await endorseFunding(ctx, id);
  const voters = await makeVoters(ctx, 20, "25000000");
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  return { ctx, id };
}

describe("L-5: events", function () {
  it("Exchanged carries the indexed request id; release emits no status event", async function () {
    const { ctx, id } = await setup();
    const { dao, gov, fundingMgr } = ctx;
    const rel = await events(fundingMgr, await fundingMgr.releaseFundingRequest(id), "ProposalStatusUpdated");
    expect(rel.length).to.equal(0);
    await fundingMgr.mintTokensForFundingRequest(id);
    await refreshFeed(ctx.mockFeed);
    const usd = (await dao.getExchangeState(id)).remaining.div(10);
    const tx = await dao.exchangeInvUsdForInv(id, usd);
    const ev = await events(dao, tx, "Exchanged");
    const raw = (await tx.wait()).logs.find((l) => l.topics[0] === dao.interface.getEventTopic("Exchanged"));
    expect(raw.topics.length).to.equal(3); // signature, requestId, user
    expect(ev.length).to.equal(1);
    expect(ev[0].args.requestId.toString()).to.equal(String(id));
    expect(ev[0].args.user).to.equal(ctx.deployer.address);
    expect(ev[0].args.invUsdAmount.toString()).to.equal(usd.toString());
  });

  it("setTreasuryOwner emits old and new", async function () {
    const { dao, gov, signers } = await deployDaoFixture();
    const old = await dao.treasuryOwner();
    const ev = await events(dao, await dao.setTreasuryOwner(signers[9].address), "TreasuryOwnerSet");
    expect(ev[0].args.previousOwner).to.equal(old);
    expect(ev[0].args.newOwner).to.equal(signers[9].address);
  });

  it("renounceEndorserShip emits EndorserRenounced", async function () {
    const { gov, signers } = await deployDaoFixture();
    const ev = await events(gov, await gov.connect(signers[3]).renounceEndorserShip(), "EndorserRenounced");
    expect(ev[0].args.endorser).to.equal(signers[3].address);
    expect(ev[0].args.wasActive).to.equal(true);
  });

  it("InvUsdToken.transferOwnership emits OwnershipTransferred", async function () {
    const { invUsd, dao, gov, signers } = await deployDaoFixture();
    const a = signers[0];
    const owner = await invUsd.owner();
    expect(owner).to.equal(dao.address);
    const T = await ethers.getContractFactory("InvUsdToken");
    const t = await T.deploy();
    const ev = await events(t, await t.transferOwnership(signers[5].address), "OwnershipTransferred");
    expect(ev[0].args.previousOwner).to.equal(a.address);
    expect(ev[0].args.newOwner).to.equal(signers[5].address);
  });
});
