// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

/// Minimal placeholder sweeper for the ANTI EIP-7702 demo.
/// The demo is about the AUTHORIZATION pattern (50 auths, one EOA,
/// one transaction), not about this contract's internals: the watcher
/// flags the burst, it never executes the delegate.
contract Sweeper {
    function execute(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        require(ok, "call failed");
        return ret;
    }
    receive() external payable {}
}
