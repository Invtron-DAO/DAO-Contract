const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo, expectError } = require("./fixtures");

/// Sign a DelegateVP so `delegate` may vote with `holder`'s power.
async function delegateVotingTo(ctx, holder, delegate) {
  const { dao } = ctx;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const nonce = await dao.nonces(holder.address);
  const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
  const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
  const types = {
    DelegateVP: [
      { name: "delegatee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const sig = await holder._signTypedData(domain, types, { delegatee: delegate.address, nonce, deadline });
  const { v, r, s } = ethers.utils.splitSignature(sig);
  await dao.delegateVPbySig(delegate.address, nonce, deadline, v, r, s);
}

describe("H-6: a ballot locks the whole counted balance", function () {
  it("a funding ballot locks the full balance, so it cannot be forwarded to a second wallet", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [a, b] = await makeVoters(ctx, 2);
    const bal = await dao.balanceOf(a.address);
    await castVote(fundingMgr, a, id, a.address, true);
    expect((await dao.lockedBalanceForFundingVote(a.address)).toString()).to.equal(bal.toString());
    // wallet chaining: A forwards its tokens to B, which would vote again on the same request
    await expectError(dao.connect(a).transfer(b.address, 1), "TokensLocked");
    await expectError(dao.connect(a).transfer(b.address, bal), "TokensLocked");
  });

  it("the caster's own balance is locked in full when its power is added to a holder's ballot", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [delegate, holder, other] = await makeVoters(ctx, 3);
    await delegateVotingTo(ctx, holder, delegate);
    await castVote(fundingMgr, delegate, id, holder.address, true);
    expect((await dao.lockedBalanceForFundingVote(delegate.address)).toString()).to.equal((await dao.balanceOf(delegate.address)).toString());
    expect((await dao.lockedBalanceForFundingVote(holder.address)).toString()).to.equal((await dao.balanceOf(holder.address)).toString());
    await expectError(dao.connect(delegate).transfer(other.address, 1), "TokensLocked");
    // after the lock ends the tokens move again
    await timeTo((await dao.tokenUnlockTimeForFundingVote(holder.address)).toNumber());
    await dao.connect(holder).transfer(other.address, 1);
  });
});
