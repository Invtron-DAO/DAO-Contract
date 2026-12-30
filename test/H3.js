const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, increaseTime, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function openElection(ctx) {
  const { dao, gov, signers, extraEndorsers, verify } = ctx;
  const cand = signers[1];
  await verify(cand.address);
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await gov.connect(cand).applyForCeo();
  const all = signers.concat(extraEndorsers);
  await endorseCeo(ctx, 1);
  return cand;
}

describe("H-3: minimum CEO voters", function () {
  it("exposes the setting and rejects zero", async function () {
    const ctx = await deployDaoFixture({ settings: { minCeoVoters: 5 } });
    expect((await ctx.gov.MIN_CEO_VOTERS()).toNumber()).to.equal(5);
    let failed = false;
    try { await deployDaoFixture({ settings: { minCeoVoters: 0 } }); } catch (e) { failed = true; }
    expect(failed).to.equal(true);
  });

  it("below the minimum the election is Defeated even with a winning margin", async function () {
    const ctx = await deployDaoFixture({ settings: { minCeoVoters: 2 } });
    const { dao, gov, deployer } = ctx;
    const cand = await openElection(ctx);
    await gov.connect(deployer).voteOnCeoByUser(1, true, deployer.address);
    expect((await gov.ceoVoterCount(1)).toNumber()).to.equal(1);
    await increaseTime(72 * 3600 + 1);
    await gov.finalizeCeoVote(1);
    expect((await gov.ceoApplications(1)).status).to.equal(3); // Defeated
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
    expect(await gov.ceoStatus(cand.address)).to.equal(0);
  });

  it("at the minimum (for and against both count) the election succeeds", async function () {
    const ctx = await deployDaoFixture({ settings: { minCeoVoters: 2 } });
    const { dao, gov, deployer, signers } = ctx;
    const cand = await openElection(ctx);
    const small = signers[2];
    await dao.transfer(small.address, E18.mul(10));
    await gov.connect(deployer).voteOnCeoByUser(1, true, deployer.address);
    await gov.connect(small).voteOnCeoByUser(1, false, small.address);
    expect((await gov.ceoVoterCount(1)).toNumber()).to.equal(2);
    await increaseTime(72 * 3600 + 1);
    await gov.finalizeCeoVote(1);
    expect(await gov.electedCeo()).to.equal(cand.address);
  });

  it("enough voters but more against is still Defeated", async function () {
    const ctx = await deployDaoFixture({ settings: { minCeoVoters: 2 } });
    const { dao, gov, deployer, signers } = ctx;
    await openElection(ctx);
    const small = signers[2];
    await dao.transfer(small.address, E18.mul(10));
    await gov.connect(deployer).voteOnCeoByUser(1, false, deployer.address);
    await gov.connect(small).voteOnCeoByUser(1, true, small.address);
    await increaseTime(72 * 3600 + 1);
    await gov.finalizeCeoVote(1);
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
  });
});
