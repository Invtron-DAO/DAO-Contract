const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, fundingDetails, expectError, increaseTime } = require("./fixtures");

async function setPrice(ctx, answer8) {
  // A round that started at the window start fills the whole 1-hour TWAP window.
  await increaseTime(2 * 3600);
  const t = (await ethers.provider.getBlock("latest")).timestamp;
  await ctx.mockFeed.pushRound(answer8, t - 3600);
  await ctx.mockFeed.pushRound(answer8, t);
}

describe("L-2: minimum soft cap and minimum valid price", function () {
  it("createFundingRequest reverts below the minimum soft cap and accepts it", async function () {
    const ctx = await deployDaoFixture({ settings: { minSoftCap: 1000 * 1e6 } });
    const { fundingMgr, dao, gov } = ctx;
    expect((await fundingMgr.MIN_SOFT_CAP()).toString()).to.equal(String(1000 * 1e6));
    await dao.approve(dao.address, ethers.constants.MaxUint256);
    await expectError(
      fundingMgr.createFundingRequest(fundingDetails({ softCapAmount: 999 * 1e6, hardCapAmount: 2000 * 1e6 })),
      "SoftCapTooLow"
    );
    await fundingMgr.createFundingRequest(fundingDetails({ softCapAmount: 1000 * 1e6, hardCapAmount: 2000 * 1e6 }));
  });

  it("fee and eligibility calls revert while the TWAP is below minValidPrice", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers, verify } = ctx;
    expect((await dao.MIN_VALID_PRICE()).toString()).to.equal("1000000000000");
    const c = signers[1];
    await verify(c.address);
    await dao.transfer(c.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(c).approve(dao.address, ethers.constants.MaxUint256);
    await dao.approve(dao.address, ethers.constants.MaxUint256);
    await setPrice(ctx, 10n); // 1e-7 USD per INV = 1e11 (18 decimals) < 1e12
    await expectError(gov.connect(c).applyForCeo(), "PriceBelowMinimum");
    await expectError(gov.connect(c).registerEndorserCandidate(), "PriceBelowMinimum");
    await expectError(fundingMgr.createFundingRequest(fundingDetails()), "PriceBelowMinimum");
    await setPrice(ctx, 1000n * 10n ** 8n);
    await fundingMgr.createFundingRequest(fundingDetails());
  });

  it("constructors reject a zero minValidPrice", async function () {
    await expectError(deployDaoFixture({ settings: { minValidPrice: 0 } }), "InvalidSettings");
  });
});
