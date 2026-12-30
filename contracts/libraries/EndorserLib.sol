//libraries/EndorserLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./Errors.sol";

library EndorserLib {
    struct EndorserCandidate {
        bool registered;
        bool active;
    }

    event EndorserCandidateRegistered(address indexed candidate);
    event EndorserVoteChanged(address indexed voter, address indexed candidate, uint256 weight);
    event EndorserChallengeSuccess(address indexed candidate, address indexed replaced);

    function registerCandidate(
        mapping(address => EndorserCandidate) storage candidates,
        address candidateAddr
    ) internal {
        if (candidates[candidateAddr].registered) revert Errors.AlreadyRegistered();
        candidates[candidateAddr].registered = true;
        emit EndorserCandidateRegistered(candidateAddr);
    }

    function voteForCandidate(
        mapping(address => address) storage votes,
        address voter,
        address candidate,
        function(address) view returns (uint256) weightOf,
        mapping(address => uint256) storage supportByCandidate,
        mapping(address => uint256) storage lastVoterWeight
    ) internal returns (uint256 weight) {
        weight = weightOf(voter);
        if (weight == 0) revert Errors.NoVotingPower();

        address prev = votes[voter];
        uint256 prevW = lastVoterWeight[voter];
        if (prev != address(0) && prevW != 0) {
            uint256 prevSupport = supportByCandidate[prev];
            supportByCandidate[prev] = prevSupport >= prevW ? (prevSupport - prevW) : 0;
        }

        votes[voter] = candidate;
        lastVoterWeight[voter] = weight;
        supportByCandidate[candidate] += weight;
    }

    function challengeCandidate(
        mapping(address => EndorserCandidate) storage candidates,
        address[] storage activeList,
        address candidate,
        uint256 maxActive,
        uint256[] memory boardSupport, // support of activeList, in order; read only when the board is full
        uint256 candidateSupport,
        uint256 minSeatSupport
    ) internal returns (address replaced) {
        if (!candidates[candidate].registered) revert Errors.CandidateNotRegistered();
        if (candidates[candidate].active) revert Errors.CandidateAlreadyActive();

        // Every seat needs the minimum support, whether it is empty or taken from a member.
        if (candidateSupport < minSeatSupport) revert Errors.NotEnoughVotes();

        if (activeList.length < maxActive) {
            activeList.push(candidate);
            candidates[candidate].active = true;
            emit EndorserChallengeSuccess(candidate, address(0));
            return (address(0));
        }

        uint256 slot;
        for (uint256 i = 1; i < boardSupport.length; i++) {
            if (boardSupport[i] < boardSupport[slot]) slot = i;
        }
        if (candidateSupport <= boardSupport[slot]) revert Errors.NotEnoughVotes();

        address weakest = activeList[slot];
        activeList[slot] = candidate;
        candidates[weakest].active = false;
        candidates[candidate].active = true;
        emit EndorserChallengeSuccess(candidate, weakest);
        return (weakest);
    }
}
