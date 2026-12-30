// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IGovernanceManager {
    function setDao(address _dao) external;

    // E-CEO
    function currentCeo() external view returns (address);
    function electedCeo() external view returns (address);
    function ceoTerm() external view returns (uint256);
    function ceoSeat() external view returns (address current, address elected);
    function releasePause(uint256 since) external view returns (uint256 paused, bool pausedNow);

    // Endorser board
    function isEndorser(address account) external view returns (bool);
    function isEligibleEndorser(address account) external view returns (bool);
    function endorserCandidates(address candidate) external view returns (bool registered, bool active);
    function rolesOf(address account) external view returns (bool ceoRole, bool seated);
    function feedTally() external view returns (uint256 eligible, uint256 cancels);

    // Funding request endorsement
    function endorseFunding(address account, uint256 requestId, uint256 floor) external returns (bool opens, uint256 votes);
    function fundingEndorsersVoted(uint256 requestId, address endorser) external view returns (bool);

    // BuybackManager votes
    function endorseBuyback(address account, uint256 number, uint256 floor) external returns (bool passes, uint256 votes);
    function buybackEndorsersVoted(uint256 number, address endorser) external view returns (bool);
}
