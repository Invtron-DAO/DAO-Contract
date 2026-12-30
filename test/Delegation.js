const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, expectError } = require("./fixtures");

const INV = (n) => ethers.utils.parseUnits(String(n), 18);

describe("Voting weight from own balance", function () {
  it("a holder has voting power from their own balance without calling delegate", async function () {
    const ctx = await deployDaoFixture();
    const { dao, deployer, fundingMgr } = ctx;
    expect((await dao.getVotes(deployer.address)).toString()).to.equal((await dao.balanceOf(deployer.address)).toString());

    const [v] = await makeVoters(ctx, 1);
    expect((await dao.getVotes(v.address)).toString()).to.equal(INV(10).toString());

    // ...and can vote straight away
    const id = await openFundingRequest(ctx);
    await castVote(fundingMgr, v, id, v.address, true);
    expect((await fundingMgr.votingPowerAtVote(id, v.address)).gt(0)).to.equal(true);
  });

  it("transfers move voting power between holders who never delegated", async function () {
    const ctx = await deployDaoFixture();
    const { dao } = ctx;
    const [a, b] = await makeVoters(ctx, 2);
    await dao.connect(a).transfer(b.address, INV(4));
    expect((await dao.getVotes(a.address)).toString()).to.equal(INV(6).toString());
    expect((await dao.getVotes(b.address)).toString()).to.equal(INV(14).toString());
  });

  it("ERC20-style delegation is removed; weight always equals the own balance", async function () {
    const ctx = await deployDaoFixture();
    const { dao } = ctx;
    const [alice, bob] = await makeVoters(ctx, 2);
    const names = Object.values(dao.interface.functions).map((f) => f.name);
    for (const fn of ["delegate", "delegateBySig", "delegates"]) expect(names).to.not.include(fn);
    expect(names).to.include.members(["delegateVPbySig", "getVotes", "getPastVotes", "nonces"]);
    expect(dao.interface.events["DelegateChanged(address,address,address)"]).to.equal(undefined);
    expect(dao.interface.events["DelegateVotesChanged(address,uint256,uint256)"]).to.equal(undefined);
    await dao.transfer(alice.address, INV(5));
    expect((await dao.getVotes(alice.address)).toString()).to.equal(INV(15).toString());
    expect((await dao.getPastVotes(alice.address, 0)).toString()).to.equal(INV(15).toString());
    expect((await dao.getVotes(bob.address)).toString()).to.equal(INV(10).toString());
  });

  it("total voting power always equals the total supply", async function () {
    const ctx = await deployDaoFixture();
    const { dao, deployer, signers, extraEndorsers } = ctx;
    const holders = (await makeVoters(ctx, 4)).concat(signers.slice(1), extraEndorsers);
    await dao.connect(holders[2]).transfer(holders[0].address, INV(3));
    await dao.connect(holders[0]).transfer(holders[3].address, INV(1));

    let votes = await dao.getVotes(deployer.address);
    for (const h of holders) votes = votes.add(await dao.getVotes(h.address));
    expect(votes.toString()).to.equal((await dao.totalSupply()).toString());
  });
});
