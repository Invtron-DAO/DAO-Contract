const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, expectError, makeCommitment, now } = require("./fixtures");

const ZERO = ethers.constants.AddressZero;
const E18 = ethers.utils.parseUnits("1", 18);

describe("O-8: removal votes can be withdrawn and drop when the Endorser leaves", function () {
  it("an Endorser withdraws its vote for the term, with an event, and may vote again", async function () {
    const { dao, gov, signers } = await deployDaoFixture({ endorserCount: 6 });
    await expectError(gov.connect(signers[1]).withdrawCeoRemovalVote(), "NoRemovalVote");
    await gov.connect(signers[1]).voteToRemoveCeo();
    await gov.connect(signers[2]).voteToRemoveCeo();
    const rc = await (await gov.connect(signers[1]).withdrawCeoRemovalVote()).wait();
    const ev = rc.events.find((e) => e.event === "CeoRemovalVoteWithdrawn");
    expect(ev.args.endorser).to.equal(signers[1].address);
    expect(ev.args.votes.toNumber()).to.equal(1);
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    await expectError(gov.connect(signers[1]).withdrawCeoRemovalVote(), "NoRemovalVote");
    // a withdrawn vote keeps the removal from happening, and the Endorser can vote again
    await gov.connect(signers[3]).voteToRemoveCeo();
    await gov.connect(signers[4]).voteToRemoveCeo();
    expect((await gov.currentCeo())).to.not.equal(ZERO); // 3 of 6
    await gov.connect(signers[1]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ZERO);
  });

  it("a leaver's vote drops and does not return when the same address is seated again", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 6 });
    const { dao, gov, signers, deployer, verify } = ctx;
    await gov.connect(signers[1]).voteToRemoveCeo();
    await gov.connect(signers[2]).voteToRemoveCeo();
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(2);
    await gov.connect(signers[1]).renounceEndorserShip();
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    expect(await gov.ceoRemovalVoted(0, signers[1].address)).to.equal(false);
    // seated again in the same term: the old vote does not come back
    const w = signers[1];
    await dao.connect(w).approve(dao.address, E18.mul(10));
    await gov.connect(w).registerEndorserCandidate();
    await dao.voteForEndorser(w.address);
    await gov.challengeEndorser(w.address);
    expect((await gov.endorserCandidates(w.address)).active).to.equal(true);
    expect(await gov.ceoRemovalVoted(0, w.address)).to.equal(false);
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    await gov.connect(w).voteToRemoveCeo(); // may vote anew
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(2);
  });

  it("a displaced Endorser's vote drops too", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov, signers, verify } = ctx;
    const weak = signers[1];
    await gov.connect(weak).voteToRemoveCeo();
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(1);
    // everyone but `weak` supports the next one in a ring, so `weak` has the least support
    const ring = signers.concat(ctx.extraEndorsers).slice(0, 50).filter((x) => x.address !== weak.address);
    for (let i = 0; i < ring.length; i++) await dao.connect(ring[i]).voteForEndorser(ring[(i + 1) % ring.length].address);
    const c = ethers.Wallet.createRandom().connect(ethers.provider);
    await ethers.provider.send("hardhat_setBalance", [c.address, "0x56BC75E2D63100000"]);
    await dao.transfer(c.address, E18.mul(100));
    await dao.connect(c).approve(dao.address, E18.mul(10));
    await verify(c.address);
    await gov.connect(c).registerEndorserCandidate();
    await dao.voteForEndorser(c.address);
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserCandidates(weak.address)).active).to.equal(false);
    expect(await gov.ceoRemovalVoted(0, weak.address)).to.equal(false);
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(0);
  });
});
