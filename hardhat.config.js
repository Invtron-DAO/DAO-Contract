require("@nomiclabs/hardhat-ethers");
require("@nomicfoundation/hardhat-verify");
require("solidity-coverage");
require("hardhat-contract-sizer");
require("dotenv").config();

module.exports = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
        details: {
          yul: true,
          yulDetails: {
            // Helps reduce stack variables and can slightly shrink code size
            stackAllocation: true,
          },
        },
      },
      viaIR: true,
      metadata: {
        // Reduce deployed bytecode size by omitting the metadata hash
        bytecodeHash: "none",
      },
    },
    overrides: {
      "contracts/INVTRON_DAO.sol": {
        version: "0.8.20",
        settings: {
          optimizer: {
            enabled: true,
            runs: 75,
            details: {
              yul: true,
              yulDetails: {
                stackAllocation: true,
              },
            },
          },
          viaIR: true,
          metadata: { bytecodeHash: "none" },
        },
      },
    },
  },
  networks: {
    hardhat: {
      allowUnlimitedContractSize: true,
    },
    // Mainnet: set MAINNET_RPC_URL and MAINNET_PRIVATE_KEY in the environment (.env, never committed).
    // chainId makes hardhat refuse an RPC endpoint of another chain.
    mainnet: {
      chainId: 1,
      url: process.env.MAINNET_RPC_URL || "",
      accounts: process.env.MAINNET_PRIVATE_KEY ? [process.env.MAINNET_PRIVATE_KEY] : [],
    },
    sepolia: {
      chainId: 11155111,
      url: `https://sepolia.infura.io/v3/${process.env.INFURA_PROJECT_ID}`,
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
      httpHeaders: {
        Authorization:
          "Basic " +
          Buffer.from(`${process.env.INFURA_PROJECT_ID}:${process.env.INFURA_PROJECT_SECRET}`).toString("base64")
      }
    }
  },
  // hardhat-verify >= 2.1 uses the Etherscan V2 API: a single API key covers every chain
  etherscan: {
    apiKey: process.env.Etherscan_API_Key,
  },
  sourcify: {
    enabled: false,
  },
  contractSizer: {
    runOnCompile: true,
    strict: true,
    except: [],
  },
};
