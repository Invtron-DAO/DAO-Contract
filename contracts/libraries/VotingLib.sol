//libraries/VotingLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "./Errors.sol";

library VotingLib {
    function castVote(
        mapping(address => uint256) storage tokenUnlockTime,
        mapping(address => uint256) storage recentVoteTimestamps,
        function(address) view returns (uint256) getVotesFunc,
        uint256 tokenLockDuration,
        address voter
    ) internal {
        if (getVotesFunc(voter) == 0) revert Errors.NoVotingPower();
        uint256 newUnlock = block.timestamp + tokenLockDuration;
        // Extend, never shorten.
        if (tokenUnlockTime[voter] < newUnlock) tokenUnlockTime[voter] = newUnlock;
        recentVoteTimestamps[voter] = block.timestamp;
    }

    function prepareDelegatedVote(
        mapping(address => address) storage delegateMap,
        mapping(address => uint256) storage tokenUnlockTime,
        mapping(address => uint256) storage recentVoteTimestamps,
        function(address) view returns (uint256) getVotesFunc,
        uint256 tokenLockDuration,
        address sender,
        address tokenHolder
    ) internal returns (address voter, uint256 power) {
        voter = tokenHolder;
        if (voter == address(0)) revert Errors.InvalidTokenHolder();
        if (voter != sender) {
            if (delegateMap[voter] != sender) revert Errors.NotAuthorizedDelegate();
        }
        castVote(
            tokenUnlockTime,
            recentVoteTimestamps,
            getVotesFunc,
            tokenLockDuration,
            voter
        );
        power = getVotesFunc(voter);
    }
}
