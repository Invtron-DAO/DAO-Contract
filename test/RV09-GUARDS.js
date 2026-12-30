// RV09 GUARDS: refusals that no other test covers, and closing a funding request that the Endorsers never opened.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixtures");
const { expectError, eventsOf, timeTo } = F;

const ZERO = ethers.constants.AddressZero;
const DEFEATED = 3;
const units = (v) => ethers.utils.parseUnits(v, 18);

describe("RV09 GUARDS: refusals without a test of their own", function () {
  this.timeout(300000);
  let ctx, dao, gov, fundingMgr, deployer, mockFeed;

  beforeEach(async () => {
    ctx = await F.deployDaoFixture();
    ({ dao, gov, fundingMgr, deployer, mockFeed } = ctx);
  });

  /// A request of the deployer that waits for the Endorsers.
  const create = async (details = {}) => {
    await dao.approve(dao.address, units("10"));
    await fundingMgr.createFundingRequest(F.fundingDetails(details));
    return (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
  };
  const vote = (id, wallet, holder = wallet.address) => F.castVote(fundingMgr, wallet, id, holder, true);

  it("anyone closes a request the Endorsers did not open, once and only after its deadline", async () => {
    const id = await create();
    const [anyone] = await F.makeVoters(ctx, 1, "1", "guards-anyone");
    const expire = () => fundingMgr.connect(anyone).expireFundingRequest(id);
    const deadline = await F.deadlineOf(fundingMgr, id);
    await timeTo(deadline - 30);
    await expectError(expire(), "FundingVotingActive");
    await timeTo(deadline);
    const [event] = eventsOf(fundingMgr, await (await expire()).wait(), "ProposalStatusUpdated");
    expect([event.args[0].toNumber(), event.args[1]]).to.deep.equal([id, DEFEATED]);
    expect(await fundingMgr.fundingStatus(id)).to.equal(DEFEATED);
    await expectError(expire(), "FundingProposalNotPending");
  });

  it("holders vote only on an open request, Endorsers only on a pending one", async () => {
    const id = await create();
    const [holder, empty] = [...(await F.makeVoters(ctx, 1, "100", "guards-holder")), ...(await F.makeVoters(ctx, 1, "0", "guards-empty"))];
    await expectError(vote(id, holder), "FundingProposalNotActiveUser");
    await F.endorseFunding(ctx, id);
    await expectError(fundingMgr.connect(ctx.signers[1]).voteOnFundingByEndorser(id), "FundingProposalNotPending");
    await expectError(vote(id, holder, ZERO), "InvalidTokenHolder");
    await expectError(vote(id, empty), "NoVotingPower");
    await vote(id, holder);
    await F.toAfterVoting(fundingMgr, id);
    await expectError(fundingMgr.expireFundingRequest(id), "FundingProposalNotPending");
  });

  it("a request needs a soft cap, a hard cap that is not lower, and a valuation", async () => {
    for (const [details, error] of [
      [{ softCapAmount: 0 }, "InvalidFundingCaps"],
      [{ hardCapAmount: 0 }, "InvalidFundingCaps"],
      [{ softCapAmount: 2000e6 + 1, hardCapAmount: 2000e6 }, "InvalidFundingCaps"],
      [{ valuation: 0 }, "InvalidValuation"],
    ]) await expectError(create(details), error);
    expect(await create({ softCapAmount: 2000e6, hardCapAmount: 2000e6 })).to.equal(0);
  });

  it("a feed answer of zero or less stops requests and ballots", async () => {
    const id = await F.openFundingRequest(ctx);
    const [holder] = await F.makeVoters(ctx, 1, "100", "guards-feed");
    for (const answer of [0, -1]) {
      await (await mockFeed.setLatestData(answer, await F.now())).wait();
      await expectError(create(), "OraclePriceInvalid");
      await expectError(vote(id, holder), "OraclePriceInvalid");
    }
  });

  it("one application per wallet, none while a successor waits, and no early activation", async () => {
    const [candidate, rival, voter] = await F.makeVoters(ctx, 3, "100", "guards-candidate");
    for (const c of [candidate, rival]) await ctx.verify(c.address);
    const apply = async (c) => {
      await dao.connect(c).approve(dao.address, units("1"));
      await gov.connect(c).applyForCeo();
    };
    await apply(candidate);
    await expectError(apply(candidate), "CeoApplicationExists");
    await expectError(apply(deployer), "CeoApplicationExists"); // the sitting E-CEO
    await F.endorseCeo(ctx, 1);
    await gov.connect(voter).voteOnCeoByUser(1, true, voter.address);
    await timeTo((await gov.ceoApplicationDeadline(1)).toNumber());
    await gov.finalizeCeoVote(1);
    expect(await gov.electedCeo()).to.equal(candidate.address);
    await expectError(apply(rival), "ElectedCeoPending");

    const ready = (await gov.electedCeoTimestamp()).toNumber() + (await gov.ELECTED_CEO_ACTIVATION_DELAY()).toNumber();
    await timeTo(ready - 30);
    await expectError(gov.activateElectedCeo(), "ActivationNotReached");
    await timeTo(ready);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(candidate.address);
  });

  it("an Endorser candidate registers once and needs a backer with INV", async () => {
    const [candidate] = await F.makeVoters(ctx, 1, "100", "guards-register");
    const [empty] = await F.makeVoters(ctx, 1, "0", "guards-backer");
    await ctx.verify(candidate.address);
    await dao.connect(candidate).approve(dao.address, units("1"));
    await gov.connect(candidate).registerEndorserCandidate();
    await expectError(gov.connect(candidate).registerEndorserCandidate(), "AlreadyRegistered");
    await expectError(dao.connect(empty).voteForEndorser(candidate.address), "NoVotingPower");
  });

  it("neither the treasury nor the owner of INV-USD can be the zero address", async () => {
    await expectError(dao.setTreasuryOwner(ZERO), "TreasuryOwnerZero");
    const token = await (await ethers.getContractFactory("InvUsdToken")).deploy();
    await expectError(token.transferOwnership(ZERO), "NewOwnerZero");
  });
});
