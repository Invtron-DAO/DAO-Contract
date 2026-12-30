/* verify-sepolia.js — verify the contracts already deployed by dv-test.js, without redeploying.
 *
 * Reads addresses from info/addressInfo.json and constructor args from constructor.env,
 * so constructor.env must still hold the values used for that deployment.
 *
 *   npx hardhat run scripts/verify-sepolia.js --network sepolia
 */

const { run, network } = require("hardhat");
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");
const { nonVotingList } = require("./lib/deploy-checks");

dotenv.config({ path: ".env" });
dotenv.config({ path: "constructor.env", override: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verify({ address, args, contract }, attempts = 5) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      console.log(`⏳ Verifying ${contract} at ${address} (attempt ${attempt}/${attempts})…`);
      await run("verify:verify", { address, constructorArguments: args, contract });
      console.log(`✅ Verified ${contract}`);
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (/already verified/i.test(msg)) {
        console.log(`✅ Already verified ${contract}`);
        return true;
      }
      if (/does not have bytecode|Unable to locate ContractCode/i.test(msg) && attempt < attempts) {
        const delay = Math.min(120000, 30000 * attempt);
        console.warn(`⚠️  Indexing lag, waiting ${delay / 1000}s…`);
        await sleep(delay);
        continue;
      }
      console.error(`❌ ${contract}: ${msg}`);
      return false;
    }
  }
  return false;
}

async function main() {
  if (network.name !== "sepolia") throw new Error("verify-sepolia.js runs only on sepolia");

  const addrs = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "info", "addressInfo.json"), "utf8")
  );
  const initialEndorsers = (process.env._initialEndorsers || "").split(/\s*,\s*/).filter(Boolean);
  const minForVoters = Number(process.env._minForVoters);
  const fundingConfig = [
    minForVoters,
    Number(process.env._endorserVotesForFundingPass),
    Number(process.env._baseRateBps),
    Number(process.env._maxRateBps),
    Number(process.env._maturationDays) * 86400,
    Number(process.env._poddSharePct),
    BigInt(process.env._minCountedHoldingUsd || 1),
    BigInt(process.env._minSoftCap),
    Number(process.env._minDaoShareBps),
    Number(process.env._maxDaoShareBps),
  ];
  const daoConfig = [BigInt(process.env._minValidPrice), Number(process.env._maxPriceAge || 86400), Number(process.env._yearlyMintCapBps || 500), Number(process.env._conversionFeeBps || 100)];
  const governanceConfig = [Number(process.env._endorserVotesForCeoPass), BigInt(process.env._minSeatSupportUsd || 1), BigInt(process.env._minCeoVoters || 1), BigInt(process.env._ceoRemovalVotes || 3), BigInt(process.env._minCeoVoteValueUsd || 1)];

  const targets = [
    { contract: "contracts/WhitelistManager.sol:WhitelistManager", address: addrs.WhitelistManager, args: [] },
    { contract: "contracts/InvUsdToken.sol:InvUsdToken", address: addrs.InvUsdToken, args: [] },
    {
      contract: "contracts/FundingManagerContract.sol:FundingManagerContract",
      address: addrs.FundingManager,
      args: [fundingConfig],
    },
    {
      contract: "contracts/GovernanceManager.sol:GovernanceManager",
      address: addrs.GovernanceManager,
      args: [process.env._initialCeo, initialEndorsers, governanceConfig],
    },
    {
      contract: "contracts/BuybackManager.sol:BuybackManager",
      address: addrs.BuybackManager,
      args: [process.env._stablecoin, process.env._uniswapV2Factory],
    },
    {
      contract: "contracts/INVTRON_DAO.sol:INVTRON_DAO",
      address: addrs.INVTRON_DAO_CONTRACT,
      args: [
        process.env._priceFeedAddress,
        process.env._treasuryOwner,
        addrs.InvUsdToken,
        addrs.WhitelistManager,
        addrs.FundingManager,
        addrs.GovernanceManager,
        addrs.BuybackManager,
        daoConfig,
        nonVotingList(process.env._nonVotingWallets),
      ],
    },
  ];

  const failed = [];
  for (const t of targets) {
    if (!(await verify(t))) failed.push(t.contract);
  }
  if (failed.length) {
    console.error(`❌ Not verified: ${failed.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("✅ All six contracts verified");
  }
}

main().catch((err) => {
  console.error("❌ Verify script failed:", err);
  process.exit(1);
});
