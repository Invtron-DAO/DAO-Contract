// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Role bits recorded for a verified wallet.
library IdentityRoles {
    uint8 internal constant FOUNDER = 1;  // may submit funding requests
    uint8 internal constant ENDORSER = 2; // may register as Endorser candidate
    uint8 internal constant CEO = 4;      // may apply for E-CEO
    uint8 internal constant ALL = FOUNDER | ENDORSER | CEO;
}

interface IWhitelistManager {
    /// @notice True when `wallet` holds any bit of `role` and its verification has not expired.
    function isVerified(address wallet, uint8 role) external view returns (bool);

    /// @notice Expiry of a live verification holding any bit of `role`; 0 when there is none.
    function verificationExpiry(address wallet, uint8 role) external view returns (uint256);

    /// @notice Appoint or dismiss a verifier while the E-CEO seat is empty. GovernanceManager only.
    function setVerifierInVacancy(address who, bool allowed) external;

    /// @notice When the pending revocation of `wallet`'s record takes effect; 0 when none is pending.
    function pendingRevocation(address wallet) external view returns (uint256);

    /// @notice Cancel a pending revocation. GovernanceManager only.
    function cancelRevocation(address wallet) external;
}
