// filterEven should return only the even numbers from the input array.
export function filterEven(nums) {
  // Bug: this currently keeps ODD numbers, not even ones.
  return nums.filter((n) => n % 2 === 1);
}
