const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, increaseTime, expectError, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const DEFEATED = 3;

async function file(ctx, cand) {
  const { dao, gov, verify } = ctx;
  await verify(cand.address);
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await gov.connect(cand).applyForCeo();
  return (await gov.nextCeoApplicationId()).toNumber() - 1;
}

async function apply(ctx, cand) {
  const id = await file(ctx, cand);
  await endorseCeo(ctx, id);
  return id;
}

async function twoOpen() {
  const ctx = await deployDaoFixture();
  const { dao, gov, deployer, signers } = ctx;
  const a = signers[1], b = signers[2], voter = signers[3];
  const id1 = await apply(ctx, a);
  // one election at a time (RV09 M2): the second application stays Pending
  const id2 = await file(ctx, b);
  await dao.transfer(voter.address, E18.mul(1000));
  await gov.connect(deployer).voteOnCeoByUser(id1, true, deployer.address);
  await increaseTime(72 * 3600 + 1);
  return { ...ctx, a, b, id1, id2 };
}

describe("H-4: first elected CEO locks in", function () {
  it("second winner closes as Defeated and cannot overwrite or reset the timer", async function () {
    const { dao, gov, a, b, id1, id2, signers } = await twoOpen();
    await gov.finalizeCeoVote(id1);
    expect(await gov.electedCeo()).to.equal(a.address);
    const ts = await gov.electedCeoTimestamp();
    expect((await gov.electionEpoch()).toNumber()).to.equal(1);
    await increaseTime(3600);
    await expectError(gov.finalizeCeoVote(id2), "CeoProposalNotActiveFinalization");
    await gov.connect(signers[10]).voteOnCeoByEndorser(id2); // stale: closes it
    expect((await gov.ceoApplications(id2)).status).to.equal(DEFEATED);
    expect(await gov.electedCeo()).to.equal(a.address);
    expect((await gov.electedCeoTimestamp()).toString()).to.equal(ts.toString());
    expect(await gov.ceoStatus(a.address)).to.equal(2); // Elected
    expect(await gov.ceoStatus(b.address)).to.equal(0);
    expect((await gov.activeCeoApplication(b.address)).toNumber()).to.equal(0);
  });

  it("a stale application can be closed by expireCeoApplication any time", async function () {
    const { dao, gov, a, b, id1, id2 } = await twoOpen();
    await gov.finalizeCeoVote(id1);
    await gov.expireCeoApplication(id2);
    expect((await gov.ceoApplications(id2)).status).to.equal(DEFEATED);
    expect(await gov.ceoStatus(b.address)).to.equal(0);
    expect(await gov.electedCeo()).to.equal(a.address);
  });

  it("stale applications close on endorser and user votes instead of counting", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, deployer, signers } = ctx;
    const a = signers[1], b = signers[2], c = signers[4];
    const id1 = await apply(ctx, a);
    const id2 = await file(ctx, b);
    const id3 = await file(ctx, c);
    await gov.connect(deployer).voteOnCeoByUser(id1, true, deployer.address);
    await increaseTime(72 * 3600 + 1);
    await gov.finalizeCeoVote(id1);
    // id2 is stale: it takes no user vote, and an endorser vote closes it
    await expectError(gov.connect(deployer).voteOnCeoByUser(id2, true, deployer.address), "CeoProposalNotActive");
    await gov.connect(signers[10]).voteOnCeoByEndorser(id2);
    expect((await gov.ceoApplications(id2)).status).to.equal(DEFEATED);
    expect((await gov.ceoApplications(id2)).userVotesFor.toNumber()).to.equal(0);
    expect(await gov.ceoStatus(b.address)).to.equal(0);
    expect(await gov.ceoStatus(c.address)).to.equal(1); // c still Nominated, closes on next touch
    await gov.expireCeoApplication(id3);
    expect(await gov.ceoStatus(c.address)).to.equal(0);
  });

  it("an application created after the election is not stale", async function () {
    const ctx = await twoOpen();
    const { dao, gov, id1 } = ctx;
    await gov.finalizeCeoVote(id1);
    await increaseTime(40 * 24 * 3600);
    await gov.activateElectedCeo();
    expect((await gov.ceoApplicationEpoch(id1)).toNumber()).to.equal(0);
    expect((await gov.electionEpoch()).toNumber()).to.equal(1);
  });
});
