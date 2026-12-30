//libraries/FundingLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./ProposalLib.sol";
import "./EventLib.sol";
import "./Errors.sol";

library FundingLib {
    using ProposalLib for ProposalLib.ProposalStatus;

    struct FundingDetails {
        string projectName;
        uint256 softCapAmount;
        uint256 hardCapAmount;
        uint256 valuation; // USD(6), including the money raised; the DAO's share is the amount raised divided by it
        string country;
        string websiteUrl;
        string shortDescription;
        string companyRegistrationUrl;
        bytes32 agreementHash; // hash of the signed agreement that gives the DAO its share of the startup
        uint256 dailyLimitPercent; // daily conversion limit, in percent of the funded amount, that the startup saw
    }

    struct FundingRequest {
        address proposer;
        FundingDetails details;
        uint256 amount; // soft cap (USD6); used for the 10% per-voter cap
        uint256 deadline;
        ProposalLib.ProposalStatus status;
        uint256 endorserVotes; // counted votes at the last Endorser vote
        uint256 userVotesFor;
        uint256 userVotesAgainst;
        bool ceoApproved;
    }

    struct State {
        uint256 nextFundingRequestId;
        mapping(uint256 => FundingRequest) fundingRequests;
    }

    function createFundingRequest(
        State storage state,
        address proposer,
        FundingDetails calldata details,
        uint256 votingPeriod
    ) internal returns (uint256 id) {
        id = state.nextFundingRequestId++;
        FundingRequest storage req = state.fundingRequests[id];
        req.proposer = proposer;
        req.details = details;
        req.amount = details.softCapAmount;
        req.deadline = block.timestamp + votingPeriod;
        req.status = ProposalLib.ProposalStatus.Pending;
        emit EventLib.FundingRequestCreated(
            id,
            proposer,
            details.projectName,
            details.softCapAmount,
            details.hardCapAmount
        );
    }

}
