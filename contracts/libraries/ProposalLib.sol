//libraries/ProposalLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library ProposalLib {
    enum ProposalStatus { Pending, Active, Succeeded, Defeated, Executed, Vetoed }
}
