package app.lumi.tv.net

import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressFamilyTest {
    private val v4a = InetAddress.getByName("104.21.60.130")
    private val v4b = InetAddress.getByName("172.67.196.215")
    private val v6a = InetAddress.getByName("2606:4700:3037::ac43:c4d7")
    private val v6b = InetAddress.getByName("2606:4700:3033::6815:4519")

    @Test
    fun keepsResolverOrderWhenIpv6Answered() {
        val resolver = listOf(v6a, v6b, v4a, v4b)
        assertEquals(resolver, orderAddresses(resolver, preferIpv6 = true))
    }

    @Test
    fun putsIpv4FirstWhenIpv6IsBlackholed() {
        val resolver = listOf(v6a, v6b, v4a, v4b)
        assertEquals(listOf(v4a, v4b, v6a, v6b), orderAddresses(resolver, preferIpv6 = false))
    }

    @Test
    fun neverDropsAnAddress() {
        val resolver = listOf(v6a, v4a, v6b, v4b)
        for (preferIpv6 in listOf(true, false)) {
            val ordered = orderAddresses(resolver, preferIpv6)
            assertEquals(resolver.toSet(), ordered.toSet())
            assertEquals(resolver.size, ordered.size)
        }
    }

    @Test
    fun leavesASingleFamilyUntouched() {
        val onlyV4 = listOf(v4a, v4b)
        assertEquals(onlyV4, orderAddresses(onlyV4, preferIpv6 = false))
        val onlyV6 = listOf(v6a, v6b)
        assertEquals(onlyV6, orderAddresses(onlyV6, preferIpv6 = true))
    }

    @Test
    fun reportsOnlyAnActualReorder() {
        var reported = 0
        orderAddresses(listOf(v6a, v4a), preferIpv6 = true) { reported++ }
        assertEquals(0, reported)
        orderAddresses(listOf(v6a, v4a), preferIpv6 = false) { reported++ }
        assertEquals(1, reported)
    }

    @Test
    fun honoursTheTestSeam() {
        AddressFamily.override = true
        assertTrue(AddressFamily.prefersIpv6())
        AddressFamily.override = false
        assertFalse(AddressFamily.prefersIpv6())
        AddressFamily.override = null
    }
}
