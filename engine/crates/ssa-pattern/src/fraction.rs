//! Exact rational time.
//!
//! Pattern time is measured in **cycles** and must be exact: `1/3 + 1/3 + 1/3`
//! has to land precisely on the next cycle or events get duplicated or lost at
//! window boundaries. [`Fraction`] stores a normalised `i64` numerator and a
//! positive `i64` denominator; every operation runs on `i128` intermediates and
//! is reduced before narrowing back.

use std::cmp::Ordering;
use std::fmt;
use std::ops::{Add, AddAssign, Div, Mul, Neg, Sub, SubAssign};

/// Largest denominator [`Fraction::from_f64`] will produce.
pub const MAX_F64_DENOMINATOR: i64 = 1_000_000;

/// An exact rational number `num / den` with `den > 0` and `gcd(num, den) == 1`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Fraction {
    num: i64,
    den: i64,
}

fn gcd(mut a: i128, mut b: i128) -> i128 {
    a = a.abs();
    b = b.abs();
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

impl Fraction {
    /// Zero.
    pub const ZERO: Fraction = Fraction { num: 0, den: 1 };
    /// One.
    pub const ONE: Fraction = Fraction { num: 1, den: 1 };

    /// Builds `num / den`, normalised. A zero denominator yields [`Fraction::ZERO`]
    /// (use [`Fraction::checked_new`] to detect it).
    pub fn new(num: i64, den: i64) -> Self {
        Self::checked_new(num, den).unwrap_or(Self::ZERO)
    }

    /// Builds `num / den`, or `None` when `den == 0`.
    pub fn checked_new(num: i64, den: i64) -> Option<Self> {
        if den == 0 {
            None
        } else {
            Some(Self::from_i128(i128::from(num), i128::from(den)))
        }
    }

    /// An integer.
    pub const fn from_int(n: i64) -> Self {
        Fraction { num: n, den: 1 }
    }

    /// Normalises a wide ratio. If the reduced value still does not fit `i64`,
    /// both terms are halved until it does (a tiny, deterministic precision loss
    /// that only happens with pathological inputs).
    fn from_i128(mut n: i128, mut d: i128) -> Self {
        if d == 0 {
            return Self::ZERO;
        }
        if d < 0 {
            n = -n;
            d = -d;
        }
        let g = gcd(n, d);
        if g > 1 {
            n /= g;
            d /= g;
        }
        let limit = i128::from(i64::MAX);
        if n.abs() > limit || d > limit {
            while n.abs() > limit || d > limit {
                n /= 2;
                d /= 2;
            }
            if d == 0 {
                d = 1;
            }
            let g = gcd(n, d);
            if g > 1 {
                n /= g;
                d /= g;
            }
        }
        // Both fit by construction.
        Fraction {
            num: n as i64,
            den: d as i64,
        }
    }

    /// Numerator (sign carrier).
    pub const fn num(self) -> i64 {
        self.num
    }

    /// Denominator (always positive).
    pub const fn den(self) -> i64 {
        self.den
    }

    /// Largest integer `<= self`.
    pub const fn floor(self) -> i64 {
        self.num.div_euclid(self.den)
    }

    /// Smallest integer `>= self`.
    pub const fn ceil(self) -> i64 {
        let f = self.floor();
        if f * self.den == self.num { f } else { f + 1 }
    }

    /// Start of the cycle containing `self` (Tidal's `sam`).
    pub const fn sam(self) -> Self {
        Self::from_int(self.floor())
    }

    /// Start of the next cycle (Tidal's `nextSam`).
    pub const fn next_sam(self) -> Self {
        Self::from_int(self.floor() + 1)
    }

    /// Position inside the cycle, in `[0, 1)`.
    pub fn cycle_pos(self) -> Self {
        self - self.sam()
    }

    /// `true` when the value is an integer.
    pub const fn is_integer(self) -> bool {
        self.den == 1
    }

    /// `true` when zero.
    pub const fn is_zero(self) -> bool {
        self.num == 0
    }

    /// Absolute value.
    pub fn abs(self) -> Self {
        Self::from_i128(i128::from(self.num).abs(), i128::from(self.den))
    }

    /// Nearest `f64`.
    pub fn to_f64(self) -> f64 {
        self.num as f64 / self.den as f64
    }

    /// Rounds half up to the nearest integer (`floor(self + 1/2)`), as `i128`.
    pub fn round(self) -> i128 {
        (2 * i128::from(self.num) + i128::from(self.den)).div_euclid(2 * i128::from(self.den))
    }

    /// Best rational approximation of `x` with a denominator up to
    /// [`MAX_F64_DENOMINATOR`] (continued fractions). Decimal literals such as
    /// `0.25`, `1.5` and `0.3333333333333333` come back exact (`1/4`, `3/2`, `1/3`).
    /// Returns `None` for NaN, infinities and `|x| > 1e15`.
    pub fn from_f64(x: f64) -> Option<Self> {
        if !x.is_finite() || x.abs() > 1e15 {
            return None;
        }
        let neg = x < 0.0;
        let target = x.abs();
        let mut v = target;
        let (mut p0, mut q0, mut p1, mut q1) = (0i128, 1i128, 1i128, 0i128);
        for _ in 0..64 {
            let a = v.floor();
            let ai = a as i128;
            let p2 = ai * p1 + p0;
            let q2 = ai * q1 + q0;
            if q2 > i128::from(MAX_F64_DENOMINATOR) {
                break;
            }
            (p0, q0, p1, q1) = (p1, q1, p2, q2);
            let approx = p1 as f64 / q1 as f64;
            let frac = v - a;
            if (approx - target).abs() <= 1e-13 * target.max(1.0) || frac <= 0.0 {
                break;
            }
            v = 1.0 / frac;
        }
        if q1 == 0 {
            return None;
        }
        Some(Self::from_i128(if neg { -p1 } else { p1 }, q1))
    }

    /// Smaller of two values.
    pub fn min(self, other: Self) -> Self {
        if self <= other { self } else { other }
    }

    /// Larger of two values.
    pub fn max(self, other: Self) -> Self {
        if self >= other { self } else { other }
    }
}

impl Default for Fraction {
    fn default() -> Self {
        Self::ZERO
    }
}

impl From<i64> for Fraction {
    fn from(n: i64) -> Self {
        Self::from_int(n)
    }
}

impl Ord for Fraction {
    fn cmp(&self, other: &Self) -> Ordering {
        (i128::from(self.num) * i128::from(other.den))
            .cmp(&(i128::from(other.num) * i128::from(self.den)))
    }
}

impl PartialOrd for Fraction {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Add for Fraction {
    type Output = Fraction;
    fn add(self, o: Fraction) -> Fraction {
        Fraction::from_i128(
            i128::from(self.num) * i128::from(o.den) + i128::from(o.num) * i128::from(self.den),
            i128::from(self.den) * i128::from(o.den),
        )
    }
}

impl Sub for Fraction {
    type Output = Fraction;
    fn sub(self, o: Fraction) -> Fraction {
        self + (-o)
    }
}

impl Mul for Fraction {
    type Output = Fraction;
    fn mul(self, o: Fraction) -> Fraction {
        Fraction::from_i128(
            i128::from(self.num) * i128::from(o.num),
            i128::from(self.den) * i128::from(o.den),
        )
    }
}

impl Div for Fraction {
    type Output = Fraction;
    /// Division by zero yields [`Fraction::ZERO`].
    fn div(self, o: Fraction) -> Fraction {
        Fraction::from_i128(
            i128::from(self.num) * i128::from(o.den),
            i128::from(self.den) * i128::from(o.num),
        )
    }
}

impl Neg for Fraction {
    type Output = Fraction;
    fn neg(self) -> Fraction {
        Fraction::from_i128(-i128::from(self.num), i128::from(self.den))
    }
}

impl AddAssign for Fraction {
    fn add_assign(&mut self, o: Fraction) {
        *self = *self + o;
    }
}

impl SubAssign for Fraction {
    fn sub_assign(&mut self, o: Fraction) {
        *self = *self - o;
    }
}

impl fmt::Display for Fraction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.den == 1 {
            write!(f, "{}", self.num)
        } else {
            write!(f, "{}/{}", self.num, self.den)
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::float_cmp)]
    use super::*;

    fn f(n: i64, d: i64) -> Fraction {
        Fraction::new(n, d)
    }

    #[test]
    fn normalises_sign_and_gcd() {
        assert_eq!(f(2, -4), f(-1, 2));
        assert_eq!(f(-2, -4).num(), 1);
        assert_eq!(f(-2, -4).den(), 2);
        assert_eq!(f(3, 0), Fraction::ZERO);
        assert!(Fraction::checked_new(1, 0).is_none());
    }

    #[test]
    fn arithmetic_is_exact() {
        let third = f(1, 3);
        assert_eq!(third + third + third, Fraction::ONE);
        assert_eq!(f(3, 4) - f(1, 4), f(1, 2));
        assert_eq!(f(2, 3) * f(3, 4), f(1, 2));
        assert_eq!(f(1, 2) / f(1, 4), Fraction::from_int(2));
        assert_eq!(-f(1, 2), f(-1, 2));
        assert_eq!(f(1, 2) / Fraction::ZERO, Fraction::ZERO);
    }

    #[test]
    fn ordering_and_cycle_helpers() {
        assert!(f(1, 3) < f(1, 2));
        assert_eq!(f(7, 2).floor(), 3);
        assert_eq!(f(7, 2).ceil(), 4);
        assert_eq!(f(-1, 2).floor(), -1);
        assert_eq!(f(-1, 2).ceil(), 0);
        assert_eq!(Fraction::from_int(2).ceil(), 2);
        assert_eq!(f(7, 2).sam(), Fraction::from_int(3));
        assert_eq!(f(7, 2).next_sam(), Fraction::from_int(4));
        assert_eq!(f(-1, 4).cycle_pos(), f(3, 4));
        assert_eq!(f(5, 2).round(), 3);
        assert_eq!(f(-5, 2).round(), -2);
        assert_eq!(f(1, 3).min(f(1, 4)), f(1, 4));
    }

    #[test]
    fn from_f64_recovers_simple_ratios() {
        assert_eq!(Fraction::from_f64(0.25).unwrap(), f(1, 4));
        assert_eq!(Fraction::from_f64(-1.5).unwrap(), f(-3, 2));
        assert_eq!(Fraction::from_f64(1.0 / 3.0).unwrap(), f(1, 3));
        assert_eq!(Fraction::from_f64(124.0 / 60.0 / 4.0).unwrap(), f(31, 60));
        assert_eq!(Fraction::from_f64(0.0).unwrap(), Fraction::ZERO);
        assert!(Fraction::from_f64(f64::NAN).is_none());
    }

    #[test]
    fn huge_values_do_not_panic() {
        let big = Fraction::new(i64::MAX - 1, 3);
        let p = big * big;
        assert!(p.den() > 0);
        let s = Fraction::new(1, i64::MAX - 7) + Fraction::new(1, i64::MAX - 11);
        assert!(s > Fraction::ZERO);
    }

    #[test]
    fn display() {
        assert_eq!(f(3, 4).to_string(), "3/4");
        assert_eq!(Fraction::from_int(-2).to_string(), "-2");
    }
}
