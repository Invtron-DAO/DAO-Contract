// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IFundingManager {
    function setDao(address _dao) external;

    /// @notice Seconds a balance takes to reach the maximum voting rate.
    function MATURATION_PERIOD() external view returns (uint256);

    function nextFundingRequestId() external view returns (uint256);

    function fundingStatus(uint256 id) external view returns (uint8);

    function fundingAmount(uint256 id) external view returns (uint256);

    function proposerOf(uint256 id) external view returns (address);

    /// @notice Raised amount in USD(6); final once the voting deadline has passed.
    function raisedAmount(uint256 id) external view returns (uint256);

    /// @notice Floor of the Endorser votes that open a funding request; the BuybackManager uses the same one.
    function ENDORSER_VOTES_FOR_FUNDING_PASS() external view returns (uint256);
}

